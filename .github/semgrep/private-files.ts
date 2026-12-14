// SPDX-License-Identifier: GPL-3.0-or-later
// The cases for the rule in private-files.yml, for `semgrep --test`, where
// the code around each one keeps its files to the person: a line under
// `ruleid:` must be found, a line under `ok:` must not. This file is never
// built or run; it only has to parse. Code with no private neighbours, where
// nothing must be found, can't be a case: every case file must have a
// finding, and the neighbours are read across the whole file.
import { createServer } from 'node:net';
import * as net from 'node:net';
import {
  chmod,
  copyFile,
  createWriteStream,
  mkdir,
  mkdtemp,
  open,
  writeFile,
} from 'node:fs/promises';
import * as fs from 'node:fs';
import path from 'node:path';

declare const socketFile: string;

async function files(dir: string, file: string) {
  await mkdir(dir, { mode: 0o700 });
  // ruleid: made-without-private-mode
  await writeFile(file, 'secret');
  // ruleid: made-without-private-mode
  await mkdir(path.join(dir, 'more'), { recursive: true });
  // ruleid: made-without-private-mode
  fs.writeFileSync(file, 'secret', 'utf8');
  // ruleid: made-without-private-mode
  createWriteStream(file, { flags: 'a' });
  // ruleid: made-without-private-mode
  await open(file, 'w');
  // ruleid: made-without-private-mode
  await fs.promises.appendFile(file, 'more');

  // ok: made-without-private-mode
  await writeFile(file, 'secret', { mode: 0o600 });
  // ok: made-without-private-mode
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // ok: made-without-private-mode
  await open(file, 'wx', 0o600);
  // ok: made-without-private-mode
  await open(file, 'r');
  // ok: made-without-private-mode
  await writeFile(file, 'secret');
  await chmod(file, 0o600);
  // ok: made-without-private-mode
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o700);
  // ok: made-without-private-mode
  await mkdtemp(path.join(dir, 'work-'));
  // ok: made-without-private-mode
  await copyFile(file, path.join(dir, 'copy'));
}

function sockets() {
  const open = createServer(() => {});
  // ruleid: made-without-private-mode
  open.listen(socketFile, () => {});

  const alsoOpen = net.createServer();
  // ruleid: made-without-private-mode
  alsoOpen.listen(socketFile);

  const kept = createServer(() => {});
  const before = process.umask(0o077);
  try {
    // ok: made-without-private-mode
    kept.listen(socketFile, () => {});
  } finally {
    process.umask(before);
  }

  const onPort = createServer(() => {});
  // ok: made-without-private-mode
  onPort.listen(0, '127.0.0.1');
}

export { files, sockets };
