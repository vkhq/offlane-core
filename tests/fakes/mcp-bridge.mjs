// SPDX-License-Identifier: GPL-3.0-or-later
// A stand-in for Offlane's MCP bridge, for tests on any machine: it does
// what the bridge does for an AI app that starts it, against a core run from
// a checkout. It takes the access key from OFFLANE_KEY and forgets it, finds
// the socket at OFFLANE_SOCKET and the development secret beside it, says
// hello in frames as an `mcp` client, then copies the app's stdin to the
// socket and the socket to stdout byte for byte. Nothing else is ever
// written to stdout; what goes wrong goes to stderr. It ends when stdin
// closes or the socket does, and fails if the core turns it away.
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';

const key = process.env.OFFLANE_KEY ?? '';
delete process.env.OFFLANE_KEY;
const file = process.env.OFFLANE_SOCKET ?? '';

const socket = connect(file);
let relaying = false;
let pending = Buffer.alloc(0);

/** Says why on stderr and goes, without a word on stdout. */
const fail = (why) => {
  process.stderr.write(`offlane-mcp: ${why}\n`);
  process.exitCode = 1;
  socket.destroy();
  process.stdin.destroy();
};

const frame = (message) => {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(5);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
};

const hello = (dev) =>
  frame({
    jsonrpc: '2.0',
    id: 0,
    method: 'hello',
    params: {
      protocol: [1, 1],
      client: 'mcp',
      version: '0.0.0',
      build: 'development',
      key,
      dev,
    },
  });

/** Reads the core's frames until its answer to `hello`. */
const handshake = () => {
  while (!relaying && pending.length >= 5) {
    const length = pending.readUInt32BE(0);
    if (pending[4] !== 0 || length > 1 << 20)
      return fail('The core sent something unexpected.');
    if (pending.length < 5 + length) return;
    let message;
    try {
      message = JSON.parse(pending.subarray(5, 5 + length).toString());
    } catch {
      return fail('The core sent something unexpected.');
    }
    pending = pending.subarray(5 + length);
    if (message.method === 'challenge') {
      let dev;
      try {
        dev = readFileSync(
          path.join(path.dirname(file), 'dev-secret'),
        ).toString('hex');
      } catch {
        return fail('No development secret was found beside the socket.');
      }
      socket.write(hello(dev));
    } else if (message.id === 0) {
      if (!message.result)
        return fail(`Turned away: ${message.error?.message ?? 'no reason'}`);
      relaying = true;
      // What came after the welcome is the first of the MCP lines.
      if (pending.length > 0) process.stdout.write(pending);
      process.stdin.pipe(socket);
    }
  }
};

socket.on('data', (chunk) => {
  if (relaying) {
    process.stdout.write(chunk);
    return;
  }
  pending = Buffer.concat([pending, chunk]);
  handshake();
});
socket.on('error', (error) => {
  if (!relaying)
    fail(`The core couldn't be reached (${error.code ?? 'error'}).`);
});
socket.on('close', () => {
  if (!relaying && process.exitCode !== 1)
    fail('The core closed the connection.');
  process.stdin.destroy();
});
// Waits for the welcome before reading the app's first line.
process.stdin.pause();
