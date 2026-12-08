// Create Archive and Extract Archive from end to end. First with the
// archive program faked, so what each does around a run is seen on any
// machine: what it refuses, where it saves and what it leaves behind.
// Then, where the program is installed, through the queue with the real
// one. Every file and password is made up.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { crc32 } from 'node:zlib';

import { pdfSecrets } from '../../src/pdf/secrets';
import type { RunOptions, RunResult } from '../../src/engine/runner';
import {
  type HandlerContext,
  ToolQueue,
  type ToolHandler,
} from '../../src/tools/queue';
import { ARCHIVER } from '../../shared/archive/args';
import {
  EMPTY_ARCHIVE,
  ESCAPES,
  NEEDS_PASSWORD,
  SAME_NAME,
  WRONG_PASSWORD,
} from '../../shared/archive/entries';
import { exposureOf, grantable } from '../../shared/core/exposure';
import { localOwner } from '../../shared/core/owner';
import type { ToolJob } from '../../shared/tools';
import createHandler from '../../tools/files/create-archive/handler';
import extractHandler from '../../tools/files/extract-archive/handler';

// Reached through a link on macOS, so its real path is used throughout.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'archive-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
/** A new, empty folder for one test. */
function folder(): string {
  const dir = path.join(root, String((made += 1)));
  mkdirSync(dir);
  return dir;
}

/** A ticket for a made-up password, claimed as a run's is. */
function ticketFor(password: string): string {
  const owner = localOwner(1);
  const ticket = pdfSecrets().ticket(owner, password);
  assert.ok(pdfSecrets().claim(owner, ticket));
  return ticket;
}

type Call = { program: string; args: string[] };
type Fake = (
  call: Call,
  options: RunOptions,
) => Partial<RunResult> | Promise<Partial<RunResult>>;

/** What a handler is given, with the archive program played by `fake`. */
function contextFor(
  inputs: string[],
  values: Record<string, unknown>,
  fake: Fake,
  more: Partial<HandlerContext<Record<string, unknown>>> = {},
) {
  const calls: Call[] = [];
  const notes: string[] = [];
  const progress: (number | null)[] = [];
  const controller = new AbortController();
  const context: HandlerContext<Record<string, unknown>> = {
    input: inputs[0],
    inputs,
    values,
    signal: controller.signal,
    progress: (percent) => void progress.push(percent),
    note: (text) => void notes.push(text),
    outputPath: () => {
      throw new Error('Not named after the input.');
    },
    ffmpeg: () => {
      throw new Error('No FFmpeg here.');
    },
    run: async (program, args, options = {}) => {
      const call = { program, args };
      calls.push(call);
      return {
        code: 0,
        killed: false,
        timedOut: false,
        stderrTail: [],
        ...(await fake(call, options)),
      };
    },
    ...more,
  };
  return { context, calls, notes, progress, controller };
}

const run = (handler: ToolHandler, context: unknown) =>
  handler.run(context as Parameters<ToolHandler['run']>[0]);

/** The archive program listing `names`, then extracting them as files. */
const holding =
  (names: string[]): Fake =>
  ({ args }, options) => {
    if (args[0] === '-t') {
      for (const name of names) options.onStdout?.(name);
      return {};
    }
    const to = args[args.indexOf('-C') + 1];
    for (const name of names) {
      writeFileSync(path.join(to, name), name);
      options.onStderr?.(`x ${name}`);
    }
    return {};
  };

describe('Extract Archive, around the archive program', () => {
  test('files go beside the archive, in a new folder named after it', async () => {
    const dir = folder();
    const archive = path.join(dir, 'Photos.tar.gz');
    writeFileSync(archive, '');
    const { context, calls, notes, progress } = contextFor(
      [archive],
      { password: '' },
      holding(['one.jpg', 'two.jpg']),
    );
    await run(extractHandler, context);
    assert.deepEqual(readdirSync(path.join(dir, 'Photos')).sort(), [
      'one.jpg',
      'two.jpg',
    ]);
    assert.deepEqual(notes, ['Extracted to Photos.']);
    assert.deepEqual(progress, [null, 50, 99]);
    assert.equal(calls.length, 2);
    for (const { program, args } of calls) {
      assert.equal(program, ARCHIVER);
      // Always a passphrase, and never an empty one, so nothing is asked.
      assert.ok(args[args.indexOf('--passphrase') + 1].length > 0);
    }
    assert.deepEqual(calls[1].args.slice(0, 6), [
      '-x',
      '-v',
      '-f',
      archive,
      '-C',
      path.join(dir, 'Photos'),
    ]);
  });

  test('a name clash makes "name 2", and what was there is left alone', async () => {
    const dir = folder();
    const archive = path.join(dir, 'Photos.zip');
    writeFileSync(archive, '');
    mkdirSync(path.join(dir, 'Photos'));
    writeFileSync(path.join(dir, 'Photos', 'mine.txt'), 'mine');
    writeFileSync(path.join(dir, 'Photos 2'), 'a file of that name');
    const { context, notes } = contextFor(
      [archive],
      { password: '' },
      holding(['one.jpg']),
    );
    await run(extractHandler, context);
    assert.deepEqual(readdirSync(path.join(dir, 'Photos')), ['mine.txt']);
    assert.equal(
      readFileSync(path.join(dir, 'Photos 2'), 'utf8'),
      'a file of that name',
    );
    assert.deepEqual(readdirSync(path.join(dir, 'Photos 3')), ['one.jpg']);
    assert.deepEqual(notes, ['Extracted to Photos 3.']);
  });

  test('an archive with a name that escapes the folder is refused whole', async () => {
    for (const name of ['../evil.txt', 'a/../../evil.txt', '/etc/evil']) {
      const dir = folder();
      const archive = path.join(dir, 'Slip.zip');
      writeFileSync(archive, '');
      const { context, calls } = contextFor(
        [archive],
        { password: '' },
        holding(['ok.txt', name]),
      );
      await assert.rejects(run(extractHandler, context), { message: ESCAPES });
      // Nothing was extracted, and no folder was made for it.
      assert.equal(calls.length, 1, name);
      assert.deepEqual(readdirSync(dir), ['Slip.zip'], name);
    }
  });

  test('an empty archive, and a file that is no archive, are said plainly', async () => {
    const dir = folder();
    const archive = path.join(dir, 'Nothing.zip');
    writeFileSync(archive, '');
    const empty = contextFor([archive], { password: '' }, holding([]));
    await assert.rejects(run(extractHandler, empty.context), {
      message: EMPTY_ARCHIVE,
    });
    const not = contextFor([archive], { password: '' }, (_call, options) => {
      options.onStderr?.('bsdtar: Unrecognized archive format');
      return { code: 1 };
    });
    await assert.rejects(run(extractHandler, not.context), {
      message: 'Offlane can’t read this file as an archive.',
    });
    assert.deepEqual(readdirSync(dir), ['Nothing.zip']);
  });

  /** A locked archive: it lists, then opens only with `right`. */
  const locked =
    (right: string): Fake =>
    ({ args }, options) => {
      if (args[0] === '-t') {
        options.onStdout?.('secret.txt');
        return {};
      }
      const to = args[args.indexOf('-C') + 1];
      if (args[args.indexOf('--passphrase') + 1] === right) {
        writeFileSync(path.join(to, 'secret.txt'), 'made up');
        options.onStderr?.('x secret.txt');
        return {};
      }
      // As the program does: the file is begun, then found unreadable.
      writeFileSync(path.join(to, 'secret.txt'), '');
      options.onStderr?.(
        'x secret.txt: Incorrect passphrase: Unknown error -1',
      );
      options.onStderr?.('bsdtar: Error exit delayed from previous errors.');
      return { code: 1 };
    };

  test('a locked archive asks for its password, and leaves nothing behind', async () => {
    const dir = folder();
    const archive = path.join(dir, 'Locked.zip');
    writeFileSync(archive, '');
    const none = contextFor([archive], { password: '' }, locked('made-up'));
    await assert.rejects(run(extractHandler, none.context), {
      message: NEEDS_PASSWORD,
    });
    assert.deepEqual(readdirSync(dir), ['Locked.zip']);

    const wrong = contextFor(
      [archive],
      { password: ticketFor('not-it') },
      locked('made-up'),
    );
    await assert.rejects(run(extractHandler, wrong.context), {
      message: WRONG_PASSWORD,
    });
    assert.deepEqual(readdirSync(dir), ['Locked.zip']);

    const right = contextFor(
      [archive],
      { password: ticketFor('made-up') },
      locked('made-up'),
    );
    await run(extractHandler, right.context);
    assert.deepEqual(readdirSync(path.join(dir, 'Locked')), ['secret.txt']);
    for (const { args } of right.calls) {
      assert.equal(args[args.indexOf('--passphrase') + 1], 'made-up');
    }
  });

  test('a password’s ticket that is no longer good stops the run before any work', async () => {
    const dir = folder();
    const archive = path.join(dir, 'Locked.zip');
    writeFileSync(archive, '');
    const { context, calls } = contextFor(
      [archive],
      { password: `secret:${'a'.repeat(32)}` },
      holding(['a.txt']),
    );
    await assert.rejects(run(extractHandler, context));
    assert.equal(calls.length, 0);
  });

  test('stopped part-way, the new folder goes with what was in it', async () => {
    const dir = folder();
    const archive = path.join(dir, 'Big.zip');
    writeFileSync(archive, '');
    const { context, controller } = contextFor(
      [archive],
      { password: '' },
      ({ args }, options) => {
        if (args[0] === '-t') {
          options.onStdout?.('locked/one.bin');
          return {};
        }
        // A folder that can't be written in, as an archive may hold.
        const to = args[args.indexOf('-C') + 1];
        mkdirSync(path.join(to, 'locked'));
        writeFileSync(path.join(to, 'locked', 'one.bin'), 'half');
        mkdirSync(path.join(to, 'locked', 'deeper'), { mode: 0o500 });
        controller.abort();
        return { code: null, killed: true };
      },
    );
    await assert.rejects(run(extractHandler, context), {
      message: 'Cancelled',
    });
    assert.deepEqual(readdirSync(dir), ['Big.zip']);
  });

  test('a folder that can’t be written beside the archive is said plainly', async (t) => {
    // The user tests run as elsewhere may write anywhere.
    if (process.getuid?.() === 0) return t.skip('Runs as root.');
    const dir = folder();
    const inner = path.join(dir, 'read-only');
    mkdirSync(inner);
    const archive = path.join(inner, 'A.zip');
    writeFileSync(archive, '');
    const { chmodSync } = await import('node:fs');
    chmodSync(inner, 0o500);
    t.after(() => chmodSync(inner, 0o700));
    const { context } = contextFor(
      [archive],
      { password: '' },
      holding(['a.txt']),
    );
    await assert.rejects(run(extractHandler, context), {
      message: 'Offlane isn’t allowed to save beside this archive.',
    });
  });
});

describe('Create Archive, around the archive program', () => {
  /** A queue's naming, in `save`: the name asked for, as it is. */
  const named = (save: string, asked: string[]) => ({
    namedPath: (name: string, ext: string) => {
      asked.push(`${name}.${ext}`);
      return path.join(save, `${name}.${ext}`);
    },
  });
  /** The archive program writing something where it was told to. */
  const writes: Fake = ({ args }) => {
    writeFileSync(args[args.indexOf('-f') + 1], 'an archive');
    return {};
  };

  test('one archive of everything given, named after the one thing in it', async () => {
    const dir = folder();
    const save = folder();
    const photos = path.join(dir, 'My.Photos');
    mkdirSync(photos);
    const asked: string[] = [];
    const { context, calls } = contextFor(
      [photos],
      { format: 'TAR.GZ', password: '', name: '' },
      writes,
      named(save, asked),
    );
    await run(createHandler, context);
    assert.deepEqual(asked, ['My.Photos.tar.gz']);
    assert.equal(
      readFileSync(path.join(save, 'My.Photos.tar.gz'), 'utf8'),
      'an archive',
    );
    // Written in a folder of its own, which is gone again.
    assert.deepEqual(readdirSync(save), ['My.Photos.tar.gz']);
    const [{ program, args }] = calls;
    assert.equal(program, ARCHIVER);
    assert.notEqual(path.dirname(args[2]), save);
    assert.deepEqual(args.slice(-3), ['-C', dir, './My.Photos']);
    assert.ok(args.includes('--gzip'));
  });

  test('several things make "Archive", and a name typed is used, made safe', async () => {
    const dir = folder();
    const save = folder();
    const files = ['a.txt', 'b.txt'].map((name) => path.join(dir, name));
    for (const file of files) writeFileSync(file, 'x');
    const asked: string[] = [];
    const first = contextFor(
      files,
      { format: 'ZIP', password: '', name: '' },
      writes,
      named(save, asked),
    );
    await run(createHandler, first.context);
    const second = contextFor(
      files,
      { format: '7z', password: '', name: ' ../Tax: 2026 ' },
      writes,
      named(save, asked),
    );
    await run(createHandler, second.context);
    assert.deepEqual(asked, ['Archive.zip', '-Tax- 2026.7z']);
  });

  test('two things of one name are refused before anything is run', async () => {
    const one = folder();
    const two = folder();
    const files = [path.join(one, 'Notes.txt'), path.join(two, 'notes.TXT')];
    for (const file of files) writeFileSync(file, 'x');
    const { context, calls } = contextFor(
      files,
      { format: 'ZIP', password: '', name: '' },
      writes,
      named(folder(), []),
    );
    await assert.rejects(run(createHandler, context), { message: SAME_NAME });
    assert.equal(calls.length, 0);
  });

  test('a password is taken from its ticket and locks the ZIP', async () => {
    const dir = folder();
    const save = folder();
    const file = path.join(dir, 'a.txt');
    writeFileSync(file, 'x');
    const { context, calls } = contextFor(
      [file],
      { format: 'ZIP', password: ticketFor('made-up'), name: '' },
      writes,
      named(save, []),
    );
    await run(createHandler, context);
    const { args } = calls[0];
    assert.equal(args[args.indexOf('--passphrase') + 1], 'made-up');
    assert.ok(args.includes('zip:encryption=aes256'));
  });

  test('a failure is said in plain words, and nothing is saved', async () => {
    const dir = folder();
    const save = folder();
    const file = path.join(dir, 'a.txt');
    writeFileSync(file, 'x');
    const { context } = contextFor(
      [file],
      { format: 'ZIP', password: '', name: '' },
      ({ args }, options) => {
        writeFileSync(args[args.indexOf('-f') + 1], 'half');
        options.onStderr?.(`bsdtar: ${file}: Cannot open: Permission denied`);
        return { code: 1 };
      },
      { ...named(save, []), unusedPath: () => {} },
    );
    await assert.rejects(run(createHandler, context), {
      message: 'Offlane isn’t allowed to read everything chosen.',
    });
    assert.deepEqual(readdirSync(save), []);
  });
});

describe('archives and AI apps', () => {
  test('no grant may extract, as that saves beside the archive', () => {
    assert.equal(exposureOf('extract-archive').exposure, 'never');
    assert.ok(!grantable('extract-archive'));
  });

  test('making one is the person’s to allow, never ticked to begin with', () => {
    assert.equal(exposureOf('create-archive').exposure, 'off');
  });
});

/** A ZIP of stored files, written by hand so a name can be anything. */
function zipOf(entries: [name: string, text: string][]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const file = Buffer.from(name);
    const data = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(file.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt32LE(crc32(data), 16);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(file.length, 28);
    header.writeUInt32LE(offset, 42);
    parts.push(local, file, data);
    central.push(header, file);
    offset += local.length + file.length + data.length;
  }
  const size = central.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

/** A job of `queue`, once it has ended. */
function ended(queue: ToolQueue, id: string): Promise<ToolJob> {
  return new Promise((resolve) => {
    const look = (job: ToolJob) => {
      if (job.id !== id) return;
      if (['done', 'failed', 'cancelled'].includes(job.status)) {
        queue.off('job-updated', look);
        resolve(job);
      }
    };
    queue.on('job-updated', look);
  });
}

// Every Mac has the program; elsewhere these run only where it is put in.
describe(
  'through the queue, with the real archive program',
  { skip: !existsSync(ARCHIVER) && 'The archive program isn’t installed.' },
  () => {
    const queueIn = (save: string) =>
      new ToolQueue({
        handlers: new Map([
          ['create-archive', createHandler],
          ['extract-archive', extractHandler],
        ]),
        getFfmpeg: () => null,
        getOutputDir: () => save,
      });
    const once = async (
      queue: ToolQueue,
      tool: string,
      files: string[],
      values: Record<string, unknown>,
    ) => {
      const jobs = queue.run(tool, { files, links: [], values });
      assert.equal(jobs.length, 1);
      return ended(queue, jobs[0].id);
    };

    /** A folder and a file to pack, with names that need care. */
    function things(dir: string): string[] {
      const photos = path.join(dir, 'Photos');
      mkdirSync(path.join(photos, 'sub'), { recursive: true });
      writeFileSync(path.join(photos, 'one.txt'), 'one');
      writeFileSync(path.join(photos, 'sub', 'two.txt'), 'two');
      writeFileSync(path.join(photos, '.DS_Store'), 'finder');
      symlinkSync('./one.txt', path.join(photos, 'link'));
      const dash = path.join(dir, '-dash @at.txt');
      writeFileSync(dash, 'dash');
      const at = path.join(dir, '@at.txt');
      writeFileSync(at, 'at');
      return [photos, dash, at];
    }

    for (const [format, ext] of [
      ['ZIP', 'zip'],
      ['7z', '7z'],
      ['TAR.GZ', 'tar.gz'],
      ['TAR.XZ', 'tar.xz'],
      ['TAR.ZST', 'tar.zst'],
    ]) {
      test(`a ${format} is made, and extracts beside itself as it was packed`, async () => {
        const dir = folder();
        const save = folder();
        const queue = queueIn(save);
        const packed = await once(queue, 'create-archive', things(dir), {
          format,
          name: 'Bundle',
        });
        assert.equal(packed.status, 'done', packed.error ?? '');
        assert.deepEqual(packed.outputs, [`Bundle.${ext}`]);
        assert.deepEqual(readdirSync(save), [`Bundle.${ext}`]);

        const archive = path.join(save, `Bundle.${ext}`);
        const out = await once(queue, 'extract-archive', [archive], {});
        assert.equal(out.status, 'done', out.error ?? '');
        assert.equal(out.note, 'Extracted to Bundle.');
        const to = path.join(save, 'Bundle');
        assert.deepEqual(readdirSync(to).sort(), [
          '-dash @at.txt',
          '@at.txt',
          'Photos',
        ]);
        // Finder's own file was left out; the link is still a link.
        assert.deepEqual(readdirSync(path.join(to, 'Photos')).sort(), [
          'link',
          'one.txt',
          'sub',
        ]);
        assert.equal(
          readFileSync(path.join(to, 'Photos', 'sub', 'two.txt'), 'utf8'),
          'two',
        );
        assert.equal(readFileSync(path.join(to, '@at.txt'), 'utf8'), 'at');

        // Again: beside the first, never over it.
        const again = await once(queue, 'extract-archive', [archive], {});
        assert.equal(again.note, 'Extracted to Bundle 2.');
        assert.ok(existsSync(path.join(save, 'Bundle 2', 'Photos', 'one.txt')));
      });
    }

    test('a locked ZIP opens only with its password, and leaves nothing otherwise', async () => {
      const dir = folder();
      const save = folder();
      const queue = queueIn(save);
      const file = path.join(dir, 'secret.txt');
      writeFileSync(file, 'made up');
      const packed = await once(queue, 'create-archive', [file], {
        format: 'ZIP',
        password: ticketFor('made-up'),
      });
      assert.equal(packed.status, 'done', packed.error ?? '');
      const archive = path.join(save, 'secret.zip');
      // Not readable as it is: the text isn't in the file.
      assert.ok(!readFileSync(archive).includes('made up'));

      const none = await once(queue, 'extract-archive', [archive], {});
      assert.equal(none.status, 'failed');
      assert.equal(none.error, NEEDS_PASSWORD);
      const wrong = await once(queue, 'extract-archive', [archive], {
        password: ticketFor('not-it'),
      });
      assert.equal(wrong.error, WRONG_PASSWORD);
      assert.deepEqual(readdirSync(save), ['secret.zip']);

      const right = await once(queue, 'extract-archive', [archive], {
        password: ticketFor('made-up'),
      });
      assert.equal(right.status, 'done', right.error ?? '');
      assert.equal(
        readFileSync(path.join(save, 'secret', 'secret.txt'), 'utf8'),
        'made up',
      );
    });

    test('a real archive with a name that climbs out is refused, and nothing is written', async () => {
      const outer = folder();
      const dir = path.join(outer, 'inner');
      mkdirSync(dir);
      const archive = path.join(dir, 'Slip.zip');
      writeFileSync(
        archive,
        zipOf([
          ['ok.txt', 'fine'],
          ['../evil.txt', 'out'],
        ]),
      );
      const job = await once(
        queueIn(folder()),
        'extract-archive',
        [archive],
        {},
      );
      assert.equal(job.status, 'failed');
      assert.equal(job.error, ESCAPES);
      assert.deepEqual(readdirSync(dir), ['Slip.zip']);
      assert.deepEqual(readdirSync(outer), ['inner']);
    });

    test('a file that is no archive is said plainly', async () => {
      const dir = folder();
      const file = path.join(dir, 'notes.zip');
      writeFileSync(file, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]));
      const job = await once(queueIn(folder()), 'extract-archive', [file], {});
      assert.equal(job.status, 'failed');
      assert.equal(job.error, 'Offlane can’t read this file as an archive.');
      assert.deepEqual(readdirSync(dir), ['notes.zip']);
    });

    test('the save folder inside what is packed doesn’t pack the archive into itself', async () => {
      const dir = folder();
      const photos = path.join(dir, 'Photos');
      const save = path.join(photos, 'Saved');
      mkdirSync(save, { recursive: true });
      writeFileSync(path.join(photos, 'one.txt'), 'one');
      const queue = queueIn(save);
      const packed = await once(queue, 'create-archive', [photos], {});
      assert.equal(packed.status, 'done', packed.error ?? '');
      const out = await once(
        queue,
        'extract-archive',
        [path.join(save, 'Photos.zip')],
        {},
      );
      assert.equal(out.status, 'done', out.error ?? '');
      assert.deepEqual(
        readdirSync(path.join(save, 'Photos', 'Photos')).sort(),
        ['Saved', 'one.txt'],
      );
      assert.deepEqual(
        readdirSync(path.join(save, 'Photos', 'Photos', 'Saved')),
        [],
      );
    });
  },
);
