// The decisions around an archive, with no archive program run: the
// argument lists, the names refused, the new folder's name and the words
// for a failure.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ARCHIVER,
  createArgs,
  extractArgs,
  listArgs,
  namesEntry,
} from '../../shared/archive/args';
import {
  escapes,
  failureWords,
  freeName,
  NEEDS_PASSWORD,
  numbered,
  problemIn,
  sameName,
  worse,
  WRONG_PASSWORD,
} from '../../shared/archive/entries';
import {
  ARCHIVE_ENDINGS,
  archiveName,
  archiveStem,
  CREATE_FORMATS,
  CREATE_LABELS,
  createFormat,
  isArchiveName,
  LOCKING_LABELS,
} from '../../shared/archive/formats';

describe('argument lists', () => {
  const items = [
    { dir: '/Users/me/Desktop', name: 'Photos' },
    { dir: '/Users/me/Notes', name: '-draft.txt' },
    { dir: '/Users/me/Notes', name: '@home.txt' },
  ];

  test('only the archive program macOS ships is run', () => {
    assert.equal(ARCHIVER, '/usr/bin/bsdtar');
  });

  test('a ZIP of several things, each at the top under its own name', () => {
    assert.deepEqual(
      createArgs({
        output: '/tmp/work/archive.zip',
        format: createFormat('ZIP'),
        items,
      }),
      [
        '-c',
        '-f',
        '/tmp/work/archive.zip',
        '--format',
        'zip',
        '--no-mac-metadata',
        '--exclude',
        '.DS_Store',
        '-s',
        ',^\\./,,S',
        '-C',
        '/Users/me/Desktop',
        './Photos',
        '-C',
        '/Users/me/Notes',
        './-draft.txt',
        '-C',
        '/Users/me/Notes',
        './@home.txt',
      ],
    );
  });

  test('no name given can be read as an option or as an archive to copy', () => {
    const args = createArgs({
      output: '/tmp/o.zip',
      format: createFormat('ZIP'),
      items,
    });
    const names = args.slice(args.indexOf('-C'));
    for (let at = 0; at < names.length; at += 3) {
      assert.equal(names[at], '-C');
      assert.ok(names[at + 1].startsWith('/'));
      assert.ok(names[at + 2].startsWith('./'));
    }
  });

  test('each format is asked for by its own flags', () => {
    const flags = (label: string) => {
      const args = createArgs({
        output: '/o',
        format: createFormat(label),
        items: [],
      });
      return args.slice(3, args.indexOf('--no-mac-metadata'));
    };
    assert.deepEqual(flags('ZIP'), ['--format', 'zip']);
    assert.deepEqual(flags('7z'), ['--format', '7zip']);
    assert.deepEqual(flags('TAR.GZ'), ['--format', 'pax', '--gzip']);
    assert.deepEqual(flags('TAR.XZ'), ['--format', 'pax', '--xz']);
    assert.deepEqual(flags('TAR.ZST'), ['--format', 'pax', '--zstd']);
  });

  test('a password locks a ZIP with AES-256, and is given to no other format', () => {
    const locked = createArgs({
      output: '/o',
      format: createFormat('ZIP'),
      items: [],
      passphrase: 'made-up',
    });
    assert.deepEqual(locked.slice(5, 9), [
      '--options',
      'zip:encryption=aes256',
      '--passphrase',
      'made-up',
    ]);
    for (const label of ['7z', 'TAR.GZ', 'TAR.XZ', 'TAR.ZST']) {
      const args = createArgs({
        output: '/o',
        format: createFormat(label),
        items: [],
        passphrase: 'made-up',
      });
      assert.ok(!args.includes('--passphrase'), label);
      assert.ok(!args.includes('made-up'), label);
    }
  });

  test('what is to be left out is, after Finder’s own files', () => {
    const args = createArgs({
      output: '/o',
      format: createFormat('ZIP'),
      items: [],
      leaveOut: ['.work-*'],
    });
    assert.deepEqual(args.slice(6, 10), [
      '--exclude',
      '.DS_Store',
      '--exclude',
      '.work-*',
    ]);
  });

  test('listing and extracting always give a passphrase, so nothing is asked', () => {
    assert.deepEqual(listArgs({ archive: '/a/b.zip', passphrase: 'p' }), [
      '-t',
      '-f',
      '/a/b.zip',
      '--passphrase',
      'p',
    ]);
    assert.deepEqual(
      extractArgs({ archive: '/a/b.zip', folder: '/a/b', passphrase: 'p' }),
      ['-x', '-v', '-f', '/a/b.zip', '-C', '/a/b', '--passphrase', 'p'],
    );
  });

  test('extracting never asks for absolute names or links to be followed', () => {
    const args = extractArgs({ archive: '/a', folder: '/b', passphrase: 'p' });
    for (const flag of ['-P', '--absolute-paths', '--insecure', '-U']) {
      assert.ok(!args.includes(flag), flag);
    }
  });

  test('a line naming something extracted is told from the rest', () => {
    assert.ok(namesEntry('x Photos/one.jpg'));
    assert.ok(!namesEntry('bsdtar: Error exit delayed from previous errors.'));
  });
});

describe('names that would leave the folder', () => {
  test('those that climb out, or start at the top of the disk, are refused', () => {
    for (const name of [
      '../evil.txt',
      'a/../../evil.txt',
      'a/..',
      '..',
      '/etc/passwd',
      '/abs.txt',
      './../x',
    ]) {
      assert.ok(escapes(name), name);
    }
  });

  test('those that stay inside are let through, dots and all', () => {
    for (const name of [
      'ok.txt',
      './a/b.txt',
      'a/b/',
      '..hidden',
      'a/..b/c',
      'a/b..',
      '...',
      'a\\..\\b',
    ]) {
      assert.ok(!escapes(name), name);
    }
  });
});

describe('the new folder’s name', () => {
  test('a name clash makes "name 2", then "name 3"', () => {
    assert.equal(numbered('Photos', 1), 'Photos');
    assert.equal(numbered('Photos', 2), 'Photos 2');
    const there = new Set(['Photos', 'Photos 2']);
    assert.equal(
      freeName('Photos', () => false),
      'Photos',
    );
    assert.equal(
      freeName('Photos', (name) => name === 'Photos'),
      'Photos 2',
    );
    assert.equal(
      freeName('Photos', (name) => there.has(name)),
      'Photos 3',
    );
  });

  test('it gives up after a thousand', () => {
    assert.equal(
      freeName('Photos', () => true),
      null,
    );
  });

  test('it is the archive’s name without its ending', () => {
    assert.equal(archiveStem('Photos.zip'), 'Photos');
    assert.equal(archiveStem('Photos.tar.gz'), 'Photos');
    assert.equal(archiveStem('Photos.TGZ'), 'Photos');
    assert.equal(archiveStem('site-1.2.tar.xz'), 'site-1.2');
    assert.equal(archiveStem('disc.iso'), 'disc');
    assert.equal(archiveStem('book.cbz'), 'book');
    assert.equal(archiveStem('plain'), 'plain');
  });

  test('never empty, hidden or a way out of the folder', () => {
    assert.equal(archiveStem('.zip'), 'Archive');
    assert.equal(archiveStem('...zip'), 'Archive');
    assert.equal(archiveStem('.hidden.zip'), 'hidden');
    assert.equal(archiveStem('..'), 'Archive');
  });

  test('every ending is known as an archive, whatever its case', () => {
    for (const ending of ARCHIVE_ENDINGS) {
      assert.ok(isArchiveName(`a.${ending}`), ending);
      assert.ok(isArchiveName(`a.${ending.toUpperCase()}`), ending);
    }
    assert.ok(!isArchiveName('a.txt'));
    assert.ok(!isArchiveName('zip'));
  });
});

describe('what Create Archive makes', () => {
  test('ZIP first, and only ZIP takes a password', () => {
    assert.deepEqual(CREATE_LABELS, [
      'ZIP',
      '7z',
      'TAR.GZ',
      'TAR.XZ',
      'TAR.ZST',
    ]);
    assert.deepEqual(LOCKING_LABELS, ['ZIP']);
    assert.equal(createFormat('nonsense'), CREATE_FORMATS[0]);
    assert.equal(createFormat(undefined), CREATE_FORMATS[0]);
  });

  test('an archive is named after the one thing in it, or "Archive"', () => {
    assert.equal(
      archiveName([{ name: 'report.pdf', folder: false }]),
      'report',
    );
    assert.equal(
      archiveName([{ name: 'My.Photos', folder: true }]),
      'My.Photos',
    );
    assert.equal(archiveName([{ name: '.env', folder: false }]), 'env');
    assert.equal(
      archiveName([
        { name: 'a.txt', folder: false },
        { name: 'b.txt', folder: false },
      ]),
      'Archive',
    );
  });

  test('two things of one name are found, as a disk sees names', () => {
    assert.equal(sameName(['a.txt', 'b.txt']), null);
    assert.equal(sameName(['a.txt', 'A.TXT']), 'A.TXT');
    assert.equal(sameName(['café', 'café']), 'café');
  });
});

describe('a failure in words', () => {
  test('the program’s lines are told apart', () => {
    assert.equal(
      problemIn('x a/b.txt: Incorrect passphrase: Unknown error -1'),
      'password',
    );
    assert.equal(
      problemIn('bsdtar: Too many incorrect passphrases'),
      'password',
    );
    assert.equal(
      problemIn('bsdtar: Passphrase required for this entry'),
      'password',
    );
    assert.equal(problemIn('bsdtar: Encrypted file is unsupported'), 'locked');
    assert.equal(problemIn('bsdtar: Unrecognized archive format'), 'format');
    assert.equal(
      problemIn('x a: Write failed: No space left on device'),
      'space',
    );
    assert.equal(
      problemIn('bsdtar: a: Cannot open: Permission denied'),
      'unreadable',
    );
    assert.equal(problemIn('bsdtar: Unsupported compression'), 'unsupported');
    assert.equal(problemIn('x a/b.txt'), null);
  });

  test('a wrong password is said before whatever else it caused', () => {
    let seen = worse(null, 'bsdtar: Unsupported compression');
    seen = worse(seen, 'x a: Incorrect passphrase');
    seen = worse(seen, 'bsdtar: Error exit delayed from previous errors.');
    assert.equal(seen, 'password');
  });

  test('a locked archive asks for its password, or says the one typed was wrong', () => {
    assert.equal(
      failureWords('password', { doing: 'extract' }),
      NEEDS_PASSWORD,
    );
    assert.equal(
      failureWords('password', { doing: 'extract', typed: true }),
      WRONG_PASSWORD,
    );
  });

  test('no words hold a path, whatever went wrong', () => {
    const problems = [
      'password',
      'locked',
      'space',
      'unreadable',
      'format',
      'unsupported',
      null,
    ] as const;
    for (const problem of problems) {
      for (const doing of ['create', 'extract'] as const) {
        const words = failureWords(problem, { doing });
        assert.ok(words.length > 0 && !words.includes('/'), words);
        assert.match(words, /\.$/);
      }
    }
  });
});
