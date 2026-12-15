// SPDX-License-Identifier: GPL-3.0-or-later
// Reads a zip back for the tests, from its list at the end, checking each
// file's sum, as any program that opens one does. Files are stored or
// deflated.
import assert from 'node:assert/strict';
import { crc32, inflateRawSync } from 'node:zlib';

/** The files in `bytes`, by name. */
export function unzip(bytes: Buffer): Map<string, Buffer> {
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50, 'no end record');
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  assert.equal(at + bytes.readUInt32LE(end + 12), end, 'the list’s size');
  const files = new Map<string, Buffer>();
  for (let n = 0; n < count; n += 1) {
    assert.equal(bytes.readUInt32LE(at), 0x02014b50, 'no list entry');
    const method = bytes.readUInt16LE(at + 10);
    assert.ok(method === 0 || method === 8, 'stored or deflated');
    const sum = bytes.readUInt32LE(at + 16);
    const packed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50, 'no file header');
    assert.equal(bytes.readUInt32LE(local + 14), sum);
    const start =
      local +
      30 +
      bytes.readUInt16LE(local + 26) +
      bytes.readUInt16LE(local + 28);
    const kept = bytes.subarray(start, start + packed);
    const data = method === 0 ? Buffer.from(kept) : inflateRawSync(kept);
    assert.equal(data.length, size, name);
    assert.equal(crc32(data), sum, name);
    files.set(name, data);
    at += 46 + nameLength;
  }
  return files;
}
