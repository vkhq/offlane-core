// SPDX-License-Identifier: GPL-3.0-or-later
// Certificate: only the host typed is asked, on the port typed or 443, and
// nothing is sent after the handshake; a certificate that isn't trusted,
// or has run out, is shown with what is wrong said first. No network is
// used: the handshake is a fake.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, test } from 'node:test';
import type { ConnectionOptions } from 'node:tls';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import {
  type CertificateFacts,
  certificateSaid,
  dateIn,
  MAX_OTHER_NAMES,
  nameIn,
  otherNames,
} from '../../../shared/system/certificate';
import { CARDS } from '../../../src/launcher/system/cards';
import { certificateFeature } from '../../../src/launcher/system/certificate';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import { Views } from '../../../src/launcher/views';
import { type Connect, readCertificate } from '../../../src/system/certificate';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const DAY = 86_400_000;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);

const FACTS: CertificateFacts = {
  subject: 'example.com',
  issuer: 'Example CA',
  from: NOW - 60 * DAY,
  until: NOW + 30 * DAY,
  altNames: 'DNS:example.com, DNS:www.example.com',
  trusted: true,
  problem: null,
};

describe('the phrases', () => {
  test('a host, and a port where one is typed', () => {
    const blanks = (text: string) => {
      const match = readPhrase(CARDS, text);
      assert.equal(match?.card, 'certificate', text);
      return match.blanks;
    };
    assert.deepEqual(blanks('certificate Example.com'), {
      host: 'example.com',
    });
    assert.deepEqual(blanks('ssl example.com:8443'), {
      host: 'example.com',
      port: 8443,
    });
    assert.deepEqual(blanks('cert ::1'), { host: '::1' });
    assert.deepEqual(blanks('openssl s_client -connect example.com:443'), {
      host: 'example.com',
      port: 443,
    });
    blanks("when does github.com's certificate expire");
  });

  test('never an option, an address with a path, or a port out of range', () => {
    for (const text of [
      'certificate',
      'certificate -servername x example.com',
      'cert https://example.com',
      'ssl example.com:99999',
      'certificate example',
      'certificate example.com; id',
    ]) {
      assert.notEqual(readPhrase(CARDS, text)?.card, 'certificate', text);
    }
  });
});

describe('what is read of it', () => {
  test('names, dates and other names', () => {
    assert.equal(nameIn({ CN: 'example.com', O: 'Example' }), 'example.com');
    assert.equal(nameIn({ O: ['First', 'Second'] }), 'First');
    assert.equal(nameIn({ CN: '  ' }), null);
    assert.equal(nameIn(undefined), null);
    assert.equal(dateIn('Mar 15 12:00:00 2027 GMT'), Date.UTC(2027, 2, 15, 12));
    assert.equal(dateIn('not a date'), null);
    assert.deepEqual(
      otherNames('DNS:a.com, DNS:a.com, IP Address:1.2.3.4, DNS:*.b.com'),
      ['a.com', '1.2.3.4', '*.b.com'],
    );
    const many = Array.from({ length: 30 }, (_, at) => `DNS:n${at}.com`);
    assert.equal(otherNames(many.join(', ')).length, MAX_OTHER_NAMES);
  });

  test('a trusted one, and one that runs out soon', () => {
    const said = certificateSaid('example.com', FACTS, NOW, day);
    assert.equal(said.title, 'example.com’s Certificate');
    assert.equal(said.text, 'This Mac trusts it. It was issued by Example CA.');
    assert.deepEqual(said.metadata, [
      { label: 'Issued By', value: 'Example CA' },
      { label: 'For', value: 'example.com' },
      { label: 'From', value: '2026-10-14' },
      { label: 'Until', value: '2027-01-12' },
      { label: 'Days Left', value: '30 days' },
      { label: 'Other Names', value: 'example.com, www.example.com' },
    ]);
    const soon = { ...FACTS, until: NOW + 3 * DAY + 1000 };
    assert.match(
      certificateSaid('example.com', soon, NOW, day).text,
      /It runs out in 3 days\.$/,
    );
  });

  test('what is wrong is said first, and once', () => {
    const expired = certificateSaid(
      'example.com',
      {
        ...FACTS,
        until: NOW - 2 * DAY,
        trusted: false,
        problem: 'CERT_HAS_EXPIRED',
      },
      NOW,
      day,
    );
    assert.equal(expired.title, 'example.com’s Certificate Isn’t Trusted');
    assert.equal(expired.text, 'It has run out. It was issued by Example CA.');
    assert.ok(
      expired.metadata.some(
        ({ label, value }) =>
          label === 'Days Left' && value === 'Ran out 2 days ago',
      ),
    );
    const other = certificateSaid(
      'example.org',
      { ...FACTS, trusted: false, problem: 'ERR_TLS_CERT_ALTNAME_INVALID' },
      NOW,
      day,
    );
    assert.match(other.text, /^It isn’t for example\.org\./);
    const own = certificateSaid(
      'localhost',
      { ...FACTS, trusted: false, problem: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
      NOW,
      day,
    );
    assert.match(own.text, /^It is signed by itself/);
  });
});

/** A handshake that does what a test says, and remembers what it was
 *  asked and whether anything was written. */
function fakeConnect(behave: (socket: FakeSocket) => void) {
  const made: { options: ConnectionOptions; socket: FakeSocket }[] = [];
  const connect = ((options: ConnectionOptions) => {
    const socket = new FakeSocket();
    made.push({ options, socket });
    setImmediate(() => behave(socket));
    return socket;
  }) as unknown as Connect;
  return { connect, made };
}

class FakeSocket extends EventEmitter {
  authorized = false;
  authorizationError: unknown = undefined;
  destroyed = false;
  written = 0;
  peer: object = {};
  getPeerCertificate() {
    return this.peer;
  }
  write() {
    this.written += 1;
    return true;
  }
  destroy() {
    this.destroyed = true;
    return this;
  }
}

describe('the handshake', () => {
  test('only the host, the name sent only for a name, and nothing written', async () => {
    const { connect, made } = fakeConnect((socket) => {
      socket.authorized = false;
      socket.authorizationError = 'CERT_HAS_EXPIRED';
      socket.peer = {
        subject: { CN: 'example.com' },
        issuer: { O: 'Example CA' },
        valid_from: 'Jan  1 00:00:00 2026 GMT',
        valid_to: 'Jan  1 00:00:00 2027 GMT',
        subjectaltname: 'DNS:example.com',
      };
      socket.emit('secureConnect');
    });
    const facts = await readCertificate('example.com', 8443, 1000, connect);
    assert.deepEqual(facts, {
      subject: 'example.com',
      issuer: 'Example CA',
      from: Date.UTC(2026, 0, 1),
      until: Date.UTC(2027, 0, 1),
      altNames: 'DNS:example.com',
      trusted: false,
      problem: 'CERT_HAS_EXPIRED',
    });
    const [{ options, socket }] = made;
    assert.deepEqual(options, {
      host: 'example.com',
      port: 8443,
      servername: 'example.com',
      rejectUnauthorized: false,
    });
    assert.equal(socket.written, 0);
    assert.ok(socket.destroyed);

    const byAddress = fakeConnect((one) => one.emit('error', { code: 'X' }));
    await assert.rejects(
      readCertificate('192.0.2.1', 443, 1000, byAddress.connect),
    );
    assert.equal(byAddress.made[0].options.servername, undefined);
  });

  test('a failure and a host too slow are said by a code only', async () => {
    const refused = fakeConnect((socket) =>
      socket.emit(
        'error',
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
          code: 'ECONNREFUSED',
        }),
      ),
    );
    await assert.rejects(
      readCertificate('localhost', 443, 1000, refused.connect),
      (error: Error & { code?: string }) =>
        error.code === 'ECONNREFUSED' && !error.message.includes('127.0.0.1'),
    );
    const silent = fakeConnect(() => undefined);
    await assert.rejects(
      readCertificate('example.com', 443, 20, silent.connect),
      { code: 'ETIMEDOUT' },
    );
    assert.ok(silent.made[0].socket.destroyed);
  });
});

describe('the row', () => {
  const setUp = (read: () => Promise<CertificateFacts>) => {
    const patches: ViewPatch[] = [];
    const asked: unknown[] = [];
    let shown: Promise<void> = Promise.resolve();
    const feature = certificateFeature({
      read: async (...args) => {
        asked.push(args);
        return read();
      },
      now: () => NOW,
      day,
      views: new Views((patch) => patches.push(patch)),
      shown: (done) => {
        shown = done;
      },
    });
    const run = async (text: string) => {
      const match = readPhrase(CARDS, text);
      assert.ok(match);
      const [row] = feature.rows(match);
      const pushed = feature.run({ action: 'run' } as PhraseRun, match, row);
      await shown;
      return { row, pushed, patch: patches.at(-1) };
    };
    return { run, asked };
  };

  test('asks nothing until it is run, and then only the host typed', async () => {
    const { run, asked } = setUp(async () => FACTS);
    const { row, patch } = await run('cert example.com:8443');
    assert.equal(row.title, 'Certificate of example.com:8443');
    assert.equal(row.command, 'openssl s_client -connect example.com:8443');
    assert.deepEqual(asked, [['example.com', 8443, 10_000]]);
    assert.ok(patch?.op === 'replace' && patch.payload.type === 'detail');
    assert.equal(patch.payload.title, 'example.com’s Certificate');
  });

  test('a host that can’t be reached is said plainly', async () => {
    const { run } = setUp(async () => {
      throw Object.assign(new Error('x'), { code: 'ENOTFOUND' });
    });
    const { patch } = await run('certificate nowhere.example');
    assert.ok(patch?.op === 'replace' && patch.payload.type === 'detail');
    assert.match(patch.payload.markdown, /No site called nowhere\\?\.example/);
  });
});
