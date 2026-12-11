// SPDX-License-Identifier: GPL-3.0-or-later
// A stand-in for the file index's own process, for tests on any machine: the
// same code as the real one (src/launcher/fileIndex/serve.ts), started as a
// Node child and spoken to over Node's channel, with the disk's free space
// and its watch faked so the test decides what happens.
//
// FAKE_INDEX picks what it looks through:
//   disk (the default)  the real folders under the home folder it is given
//   wide                a made-up home of FAKE_INDEX_FILES files (default
//                       500,000), a thousand to a folder, read from memory
// FAKE_INDEX_BREATHE_MS waits that long after each folder (default none).
import { setTimeout as sleep } from 'node:timers/promises';

import type { ReadFolder } from '../../src/launcher/fileIndex/crawl';
import { serveIndex } from '../../src/launcher/fileIndex/serve';

const PER_FOLDER = 1000;
const files = Number(process.env.FAKE_INDEX_FILES ?? 500_000);
const breatheMs = Number(process.env.FAKE_INDEX_BREATHE_MS ?? 0);

/** A home of `files` files in folders of a thousand, made up as read. */
const wide: ReadFolder = async (folder) => {
  const parts = folder.split('/');
  const last = parts[parts.length - 1];
  const folders = Math.ceil(files / PER_FOLDER);
  if (!last.startsWith('d')) {
    return Array.from({ length: folders }, (_, at) => ({
      path: `${folder}/d${at}`,
      folder: true,
      mtime: 1_700_000_000_000 + at,
    }));
  }
  const at = Number(last.slice(1));
  const count = Math.min(PER_FOLDER, files - at * PER_FOLDER);
  return Array.from({ length: Math.max(0, count) }, (_, one) => ({
    path: `${folder}/report ${at}-${one}.txt`,
    folder: false,
    mtime: 1_700_000_000_000 + at * PER_FOLDER + one,
  }));
};

const send = process.send?.bind(process);
if (!send) process.exit(1);

serveIndex(
  {
    send: (message) => void send(message),
    listen: (take) => process.on('message', take),
  },
  {
    exit: (code) => process.exit(code),
    indexer: {
      ...(process.env.FAKE_INDEX === 'wide' && { read: wide }),
      watch: () => () => {},
      freeSpace: async () => 1024 ** 4,
      keeps: async () => () => true,
      breathe: breatheMs > 0 ? () => sleep(breatheMs) : undefined,
    },
  },
);
process.on('disconnect', () => process.exit(0));
