import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

// The launcher's service must run where there is no Electron and no
// screen: it decides, and a face shows. This reads the import graph from
// the sources themselves, so a new import that breaks that fails here.

const src = path.resolve(__dirname, '../../..');
const service = path.join(src, 'src/launcher');

/** Every .ts file under a folder. */
function filesIn(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return filesIn(full);
    return name.endsWith('.ts') ? [full] : [];
  });
}

interface Import {
  spec: string;
  /** `import type` or `export type`: gone once compiled. */
  typeOnly: boolean;
  /** A require() in a function body, loaded only when that runs (the PDF
   *  pool's Electron, only inside Electron). */
  lazy: boolean;
}

/** What a file imports, by the specifier written. */
function importsOf(file: string): Import[] {
  const text = readFileSync(file, 'utf8');
  const found: Import[] = [];
  const statement =
    /^\s*(import|export)\s+(type\s+)?([^'";]*?\bfrom\s+)?['"]([^'"]+)['"]/gm;
  for (const match of text.matchAll(statement)) {
    found.push({
      spec: match[4] ?? '',
      typeOnly: match[2] !== undefined,
      lazy: false,
    });
  }
  for (const match of text.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    found.push({ spec: match[1] ?? '', typeOnly: false, lazy: true });
  }
  return found;
}

/** The file a relative import names, or null for a package's. */
function resolve(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    base,
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

const inside = (dir: string, file: string) =>
  file === dir || file.startsWith(`${dir}${path.sep}`);

/** Every file the service loads when it runs, starting from its own. */
function loaded(starts: string[]): Map<string, string[]> {
  const reached = new Map<string, string[]>();
  const queue = starts.map((file) => ({ file, via: [file] }));
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next || reached.has(next.file)) continue;
    reached.set(next.file, next.via);
    for (const { spec, typeOnly, lazy } of importsOf(next.file)) {
      if (typeOnly || lazy) continue;
      const target = resolve(next.file, spec);
      if (target) queue.push({ file: target, via: [...next.via, target] });
    }
  }
  return reached;
}

const short = (file: string) => path.relative(src, file);

/** The launcher's test server: a program that puts the whole core
 *  together around the service, with stand-ins for Electron's part. It sits
 *  beside the service, but the service never loads it. */
const testServer = path.join(service, 'testServer.ts');

describe('the launcher’s service, apart from any screen', () => {
  const serviceFiles = filesIn(service).filter((file) => file !== testServer);

  test('the service never loads the test server put together around it', () => {
    assert.ok(existsSync(testServer));
    assert.ok(!loaded(serviceFiles).has(testServer));
  });

  test('the service has files', () => {
    assert.ok(serviceFiles.length > 30);
  });

  test('no service file imports Electron, even for its types', () => {
    const offenders = serviceFiles.filter((file) =>
      importsOf(file).some(({ spec }) => spec === 'electron'),
    );
    assert.deepEqual(offenders.map(short), []);
  });

  test('nothing the service loads when it runs loads Electron', () => {
    const offenders = [...loaded(serviceFiles)].flatMap(([file, via]) =>
      importsOf(file).some(
        ({ spec, typeOnly, lazy }) =>
          spec === 'electron' && !typeOnly && (!lazy || inside(service, file)),
      )
        ? [via.map(short).join(' → ')]
        : [],
    );
    assert.deepEqual(offenders, []);
  });

  test('nothing the service loads is Electron’s glue, nor needs the bundler', () => {
    const glue = path.join(src, 'src/electron');
    const offenders = [...loaded(serviceFiles)].flatMap(([file, via]) =>
      inside(glue, file) ||
      readFileSync(file, 'utf8').includes('require.context')
        ? [via.map(short).join(' → ')]
        : [],
    );
    assert.deepEqual(offenders, []);
  });

  test('the effects every face carries out are pure types and checks', () => {
    const file = path.join(src, 'shared/launcher/effects.ts');
    const packages = importsOf(file).filter(
      ({ spec }) => !spec.startsWith('.'),
    );
    assert.deepEqual(packages, []);
  });

  test('a page-free check: the import reader sees the imports it should', () => {
    // So the tests above can't pass by reading nothing.
    const own = importsOf(path.join(src, 'src/electron/clipboard.ts')).map(
      ({ spec }) => spec,
    );
    assert.ok(own.includes('electron'));
    assert.ok(own.includes('../launcher'));
  });
});
