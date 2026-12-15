// SPDX-License-Identifier: GPL-3.0-or-later
// The Documents toolkit: offered on Apple silicon only, pinned by the hash
// and size of its published zip, with its size, where it comes from and
// its Java runtime's licence shown before downloading; and installed,
// checked by its program's version, updated and removed as the others
// are. Installs run against a local fake release; nothing real is
// downloaded.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { isToolkitId, toolkitNames } from '../../shared/toolkits';
import { ToolkitDocumentConverter, Turns } from '../../src/engines/documents';
import {
  buildCatalog,
  DOCUMENTS_RELEASE,
  OFFICE_CONVERT,
  type ToolkitRelease,
} from '../../src/toolkits/catalog';
import { parseFeed } from '../../src/toolkits/feed';
import { Toolkits } from '../../src/toolkits/service';
import { ToolkitMissingError, ToolkitStore } from '../../src/toolkits/store';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'toolkit-docs-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const documentsOf = (overlays = []) =>
  buildCatalog(overlays).find((definition) => definition.id === 'documents')!;

/** What the real program says to --version, with the converter's name
 *  put plainly. */
const VERSION_LINE = 'office-convert 1 (Office Convert 0.5.0, Java 25.0.5.1)';

describe('the Documents toolkit in the catalog', () => {
  test('is a toolkit of its own, by name', () => {
    assert.ok(isToolkitId('documents'));
    assert.equal(toolkitNames.documents, 'Documents');
    assert.ok(
      parseFeed({
        toolkits: {
          documents: {
            standard: {
              'mac-arm64': {
                version: '0.5.0-r2',
                host: 'example.test',
                archives: [
                  {
                    url: 'https://example.test/d.zip',
                    sha256: 'a'.repeat(64),
                    size: 1,
                  },
                ],
                binaries: { [OFFICE_CONVERT]: 'bin/office-convert' },
              },
            },
          },
        },
      }).documents?.standard['mac-arm64'],
      'a signed feed can update it',
    );
  });

  test('is pinned to the published release by its hash and size', () => {
    assert.deepEqual(DOCUMENTS_RELEASE, {
      tag: 'documents-0.5.0-r1',
      file: 'documents-0.5.0-r1-mac-arm64.zip',
      sha256:
        '991327ce1ad9119ca489e64beb2fda140926b50fb12f6c66243b16b76730d392',
      size: 90_937_815,
      version: '0.5.0-r1',
    });
    const [variant] = documentsOf().variants;
    const [release] = variant.targets['mac-arm64']!;
    assert.deepEqual(release.archives, [
      {
        url: 'https://github.com/vkhq/offlane-toolkits/releases/download/documents-0.5.0-r1/documents-0.5.0-r1-mac-arm64.zip',
        sha256: DOCUMENTS_RELEASE.sha256,
        size: DOCUMENTS_RELEASE.size,
      },
    ]);
    assert.deepEqual(release.binaries, {
      [OFFICE_CONVERT]: 'bin/office-convert',
    });
  });

  test('is checked by its program’s version: this build, and no other', () => {
    const [release] = documentsOf().variants[0].targets['mac-arm64']!;
    assert.equal(release.checks.length, 1);
    const [check] = release.checks;
    assert.equal(check.binary, OFFICE_CONVERT);
    assert.deepEqual(check.args, ['--version']);
    const pattern = new RegExp(check.expect!, 'm');
    assert.ok(pattern.test(VERSION_LINE));
    for (const other of [
      'office-convert 2 (Office Convert 0.5.0, Java 25.0.5.1)',
      'office-convert 1 (Office Convert 0.6.0, Java 25.0.5.1)',
      'office-convert 1 (Office Convert 0.5.0, Java 21.0.1)',
      'something else',
    ]) {
      assert.ok(!pattern.test(other), other);
    }
  });

  test('is offered on Apple silicon only', () => {
    const targets = Object.keys(documentsOf().variants[0].targets);
    assert.deepEqual(targets, ['mac-arm64']);
  });
});

describe('the Documents toolkit as Settings shows it', () => {
  const status = (target: string) =>
    new Toolkits({
      store: new ToolkitStore(path.join(tmp, `shown-${target}`)),
      target,
    })
      .list()
      .find((one) => one.id === 'documents')!;

  test('on Apple silicon: its size, where it comes from, and its licence, before downloading', () => {
    const shown = status('mac-arm64');
    assert.equal(shown.name, 'Documents');
    assert.equal(shown.planned, false);
    assert.equal(shown.installed, null);
    assert.deepEqual(shown.contents, [
      'Office document converter',
      'Java runtime',
    ]);
    assert.equal(shown.offers.length, 1);
    const [offer] = shown.offers;
    assert.equal(offer.id, 'standard');
    assert.equal(offer.default, true);
    assert.equal(offer.version, '0.5.0-r1');
    assert.equal(offer.size, 90_937_815);
    assert.equal(offer.host, 'github.com/vkhq/offlane-toolkits');
    assert.deepEqual(offer.license, {
      name: 'GNU GPL with the Classpath exception',
      url: 'https://openjdk.org/legal/gplv2+ce.html',
    });
  });

  test('on an Intel Mac: nothing offered, and a job is told why', () => {
    const shown = status('mac-x64');
    assert.deepEqual(shown.offers, []);
    const toolkits = new Toolkits({
      store: new ToolkitStore(path.join(tmp, 'intel')),
      target: 'mac-x64',
    });
    assert.throws(
      () => toolkits.program('documents', OFFICE_CONVERT),
      (error: unknown) =>
        !(error instanceof ToolkitMissingError) &&
        (error as Error).message ===
          'The Documents toolkit needs a Mac with Apple silicon.',
    );
  });

  test('on Apple silicon, not installed: a job is told to install it', () => {
    const toolkits = new Toolkits({
      store: new ToolkitStore(path.join(tmp, 'arm-missing')),
      target: 'mac-arm64',
    });
    assert.throws(
      () => toolkits.program('documents', OFFICE_CONVERT),
      (error: unknown) =>
        error instanceof ToolkitMissingError &&
        error.toolkit === 'documents' &&
        !error.update,
    );
  });
});

const zipAvailable = spawnSync('zip', ['-v']).status === 0;

describe(
  'installing, checking, updating and removing it',
  { skip: !zipAvailable && 'needs zip' },
  () => {
    let base = '';
    let server: http.Server;

    before(async () => {
      server = http.createServer((request, response) => {
        const name = new URL(request.url ?? '/', 'http://x').pathname.slice(1);
        const file = path.join(tmp, 'served', name);
        if (!existsSync(file)) {
          response.writeHead(404).end();
          return;
        }
        response.end(readFileSync(file));
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after(() => {
      server.closeAllConnections();
      server.close();
    });

    let n = 0;
    /**
     * A release laid out as the real zip is: the program in bin/, a Java
     * runtime beside it with a link among its notices, the converter in
     * lib/ and the licences; its program answering `--version` with
     * `version`.
     */
    function release(version: string, answer = VERSION_LINE): ToolkitRelease {
      n += 1;
      const dir = path.join(tmp, `src-${n}`);
      const files: Record<string, string> = {
        'bin/office-convert': `#!/bin/sh\n[ "$1" = --version ] && echo "${answer}"\n[ "$1" = to-pdf ] && printf '%%PDF-1.7\\n' > "$3"\nexit 0\n`,
        'runtime/bin/java': '#!/bin/sh\n',
        'runtime/legal/java.base/LICENSE':
          'GPL-2.0 with the Classpath exception',
        'lib/office-convert.jar': 'jar',
        'licenses/java-runtime-GPL-2.0-with-Classpath-exception.txt': 'GPL',
      };
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        writeFileSync(path.join(dir, file), text, { mode: 0o755 });
      }
      mkdirSync(path.join(dir, 'runtime/legal/java.xml'), { recursive: true });
      symlinkSync(
        '../java.base/LICENSE',
        path.join(dir, 'runtime/legal/java.xml/LICENSE'),
      );
      mkdirSync(path.join(tmp, 'served'), { recursive: true });
      const name = `documents-${n}.zip`;
      const zip = path.join(tmp, 'served', name);
      // -y keeps links as links, as the real zip has them.
      assert.equal(
        spawnSync('zip', ['-qry', zip, '.'], { cwd: dir }).status,
        0,
      );
      const bytes = readFileSync(zip);
      const pinned = documentsOf().variants[0].targets['mac-arm64']![0];
      return {
        ...pinned,
        version,
        host: 'localhost',
        archives: [
          {
            url: `${base}/${name}`,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            size: bytes.length,
          },
        ],
      };
    }

    const service = (root: string, offered: ToolkitRelease) =>
      new Toolkits({
        store: new ToolkitStore(root),
        target: 'mac-arm64',
        overlays: [{ documents: { standard: { 'mac-arm64': offered } } }],
      });

    const statusOf = (toolkits: Toolkits) =>
      toolkits.list().find((one) => one.id === 'documents')!;

    const builds = (root: string) =>
      readdirSync(path.join(root, 'documents')).filter(
        (name) => name !== 'current.json',
      );

    test('installs, checks its program, and the converter runs from it', async () => {
      const root = path.join(tmp, 'root-install');
      const toolkits = service(root, release('0.5.0-r1'));
      await toolkits.install('documents');
      const installed = toolkits.store.installed('documents')!;
      assert.equal(installed.variant, 'standard');
      assert.equal(installed.version, '0.5.0-r1');
      const program = toolkits.program('documents', OFFICE_CONVERT);
      assert.equal(program, path.join(installed.dir, 'bin/office-convert'));
      // Laid out as the zip is, its links kept as links.
      assert.ok(
        lstatSync(
          path.join(installed.dir, 'runtime/legal/java.xml/LICENSE'),
        ).isSymbolicLink(),
      );
      assert.ok(existsSync(path.join(installed.dir, 'lib/office-convert.jar')));
      const status = statusOf(toolkits);
      assert.deepEqual(status.install, { state: 'idle' });
      assert.equal(status.updateAvailable, false);
      assert.equal(builds(root).length, 1);

      // The converter, looking its program up as compose.ts has it.
      const converter = new ToolkitDocumentConverter({
        program: () => toolkits.program('documents', OFFICE_CONVERT),
        turns: new Turns(),
      });
      assert.equal(converter.available(), true);
      const job = path.join(tmp, 'install-job');
      mkdirSync(job);
      writeFileSync(path.join(job, 'Letter.docx'), 'a letter');
      await converter.toPdf(
        path.join(job, 'Letter.docx'),
        path.join(job, 'Letter.pdf'),
      );
      assert.equal(
        readFileSync(path.join(job, 'Letter.pdf'), 'utf8'),
        '%PDF-1.7\n',
      );
    });

    test('a build whose program isn’t the expected one is refused, said plainly, and nothing is installed', async () => {
      const root = path.join(tmp, 'root-wrong');
      const toolkits = service(
        root,
        release('0.5.0-r1', 'office-convert 1 (something else 0.4.0)'),
      );
      await assert.rejects(
        toolkits.install('documents'),
        /The downloaded Office document converter isn’t the expected build\./,
      );
      assert.equal(toolkits.store.installed('documents'), null);
      assert.deepEqual(statusOf(toolkits).install, {
        state: 'error',
        message:
          'The downloaded Office document converter isn’t the expected build.',
      });
      assert.deepEqual(builds(root), []);
    });

    test('a download that doesn’t match its hash is refused', async () => {
      const root = path.join(tmp, 'root-hash');
      const offered = release('0.5.0-r1');
      offered.archives[0] = { ...offered.archives[0], sha256: 'e'.repeat(64) };
      const toolkits = service(root, offered);
      await assert.rejects(toolkits.install('documents'), /checksum/);
      assert.equal(toolkits.store.installed('documents'), null);
    });

    test('a newer build is offered as an update, and replaces the old one', async () => {
      const root = path.join(tmp, 'root-update');
      await service(root, release('0.5.0-r1')).install('documents');
      const newer = service(root, release('0.5.0-r2'));
      const status = statusOf(newer);
      assert.equal(status.updateAvailable, true);
      assert.equal(status.update?.size, status.offers[0].size);
      await newer.install('documents');
      assert.equal(newer.store.installed('documents')?.version, '0.5.0-r2');
      assert.equal(statusOf(newer).updateAvailable, false);
      // The old build is gone: no job was using it.
      assert.equal(builds(root).length, 1);
    });

    test('removing it leaves nothing behind, and a job is told to install it again', async () => {
      const root = path.join(tmp, 'root-remove');
      const toolkits = service(root, release('0.5.0-r1'));
      await toolkits.install('documents');
      await toolkits.remove('documents');
      assert.equal(toolkits.store.installed('documents'), null);
      assert.deepEqual(readdirSync(path.join(root, 'documents')), []);
      assert.ok(!existsSync(path.join(root, '.resume-documents')));
      assert.throws(
        () => toolkits.program('documents', OFFICE_CONVERT),
        ToolkitMissingError,
      );
    });
  },
);
