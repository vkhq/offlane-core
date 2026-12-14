// SPDX-License-Identifier: GPL-3.0-or-later
// The cases for the rules in core.yml, for `semgrep --test`: a line under
// `ruleid:` must be found by that rule, a line under `ok:` must not. This
// file is never built or run; it only has to parse.
import { execFile, execFileSync, spawn } from 'node:child_process';
import * as childProcess from 'child_process';
import { spawn as start } from 'child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import * as fs from 'node:fs';
import path from 'node:path';

declare const folder: string;
declare const name: string;
declare const names: string[];
declare const shell: string;
declare const line: string;
declare function inside(root: string, relative: string): string;
declare function toolkitProgram(id: string): string;
declare function fail(error: Error): void;
declare function quote(program: string, args: unknown): string;

const SH = '/bin/sh';
const MARK = '__MARK__';

// A program started through a shell

function throughShell() {
  // ruleid: program-through-shell
  spawn('/bin/sh', ['-c', `ls ${folder}`]);
  // ruleid: program-through-shell
  execFile('zsh', ['-lc', name]);
  // ruleid: program-through-shell
  spawn(shell, ['-ilc', `cd ${folder} && ls`], { detached: true });
  // ruleid: program-through-shell
  childProcess.execFileSync(process.env.SHELL, ['-c', name]);
  // ruleid: program-through-shell
  start('bash', names);
  // ruleid: program-through-shell
  execFileSync('/bin/zsh', ['-e', '-c', 'ls ' + folder]);
  // ok: program-through-shell
  spawn(shell, ['-ilc', `printf '${MARK}%s${MARK}' "$PATH"`]);
  // ok: program-through-shell
  spawn('/bin/sh', ['-c', 'ls -1']);
  // ok: program-through-shell
  execFile('/bin/sh', [name]);
  // ok: program-through-shell
  spawn('/usr/bin/ffmpeg', ['-i', name, '-c', name]);
  // ok: program-through-shell
  execFile('/usr/bin/osascript', ['-e', name]);
  // ok: program-through-shell
  spawn('/bin/ls', names);
  // ok: program-through-shell
  execFile('/bin/ls', [folder], () => quote(shell, names));
  // ok: program-through-shell
  const found = /sh -c (.*)/.exec(name);
  return found;
}

// A program put together from text

function builtFromText() {
  // ruleid: program-from-built-string
  spawn(`${folder}/bin/${name}`, ['-version']);
  // ruleid: program-from-built-string
  execFile(folder + '/' + name, []);
  // ruleid: program-from-built-string
  childProcess.spawnSync('/usr/bin/ditto', line.split(' '));
  // ruleid: program-from-built-string
  start('/usr/bin/tar', ['-x', ...line.split(' ')]);
  // ok: program-from-built-string
  spawn(inside(folder, name), ['-version']);
  // ok: program-from-built-string
  execFile(toolkitProgram(name), ['-i', name]);
  // ok: program-from-built-string
  spawn('/usr/bin/tar', ['-xf', name, '-C', folder]);
  // ok: program-from-built-string
  execFileSync(SH, ['-n', `${folder}/run.sh`]);
  // ok: program-from-built-string
  spawn(`/usr/bin/${'true'}`, []);
  // ok: program-from-built-string
  spawn(path.join(folder, `ffmpeg${name}`), ['-version']);
  // ok: program-from-built-string
  execFile('/bin/ls', [folder], (error) =>
    fail(error ?? new Error(`${name} failed`)),
  );
}

// An archive's entry written where its name says

declare const zipfile: {
  on(event: 'entry', fn: (entry: { fileName: string }) => void): void;
};
declare const extract: {
  on(
    event: 'entry',
    fn: (header: { name: string }, stream: unknown, next: () => void) => void,
  ): void;
};
declare const admEntries: { entryName: string; getData(): Buffer }[];

function unpacking(dir: string) {
  zipfile.on('entry', async (entry) => {
    const to = path.join(dir, entry.fileName);
    // ruleid: archive-entry-outside-folder
    await writeFile(to, '');
  });
  zipfile.on('entry', async (entry) => {
    // ruleid: archive-entry-outside-folder
    await mkdir(path.resolve(dir, entry.fileName), { recursive: true });
  });
  extract.on('entry', function (header, _stream, next) {
    // ruleid: archive-entry-outside-folder
    fs.createWriteStream(dir + '/' + header.name);
    next();
  });
  for (const each of admEntries) {
    // ruleid: archive-entry-outside-folder
    fs.writeFileSync(path.join(dir, each.entryName), each.getData());
  }
  zipfile.on('entry', async (entry) => {
    const from = path.join(dir, '.part');
    // ruleid: archive-entry-outside-folder
    await rename(from, path.join(dir, entry.fileName));
  });
  for (const each of admEntries) {
    // Leaving out folders checks nothing about where a file goes.
    const named = each.entryName;
    if (named.endsWith('/')) continue;
    // ruleid: archive-entry-outside-folder
    fs.writeFileSync(path.join(dir, named), each.getData());
  }

  zipfile.on('entry', async (entry) => {
    const to = path.resolve(dir, entry.fileName);
    if (!to.startsWith(path.resolve(dir) + path.sep)) {
      throw new Error('Outside.');
    }
    // ok: archive-entry-outside-folder
    await writeFile(to, '');
  });
  zipfile.on('entry', async (entry) => {
    const to = path.resolve(dir, entry.fileName);
    const relative = path.relative(dir, to);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return;
    // ok: archive-entry-outside-folder
    await writeFile(to, '');
  });
  zipfile.on('entry', async (entry) => {
    // ok: archive-entry-outside-folder
    await writeFile(inside(dir, entry.fileName), '');
  });
  zipfile.on('entry', async (entry) => {
    // ok: archive-entry-outside-folder
    await writeFile(path.join(dir, path.basename(entry.fileName)), '');
  });
  zipfile.on('entry', async () => {
    // ok: archive-entry-outside-folder
    await writeFile(path.join(dir, name), '');
  });
}

export { builtFromText, throughShell, unpacking };
