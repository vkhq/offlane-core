// SPDX-License-Identifier: GPL-3.0-or-later
// Certificate: "certificate example.com", "ssl example.com:8443". Its row
// contacts only the host typed, on port 443 or the one typed, and only once
// it is run: a page says it is asking, then who issued the certificate,
// who it is for, when it runs out, and its other names, with what is wrong
// said first. The host is read by the {host} blank's own reader.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  CERTIFICATE_LIMIT_MS,
  CERTIFICATE_PORT,
  type CertificateFacts,
  certificateCommand,
  certificateSaid,
} from '../../../shared/system/certificate';
import type { Views } from '../views';
import { card } from './card';
import type { PhraseFeature } from './phrases';
import { type PageRead, readPage, sentence } from './readList';

export const CERTIFICATE = card({
  id: 'certificate',
  title: 'Certificate',
  phrases: [
    'certificate {host}',
    'certificate for {host}',
    'certificate of {host}',
    'cert {host}',
    'ssl {host}',
    'tls {host}',
    'ssl certificate {host}',
    'ssl certificate for {host}',
    '{host} certificate',
    '{host} ssl certificate',
    "{host}'s certificate",
    'when does {host} certificate expire',
    "when does {host}'s certificate expire",
    'certificate {host}:{port}',
    'cert {host}:{port}',
    'ssl {host}:{port}',
    'tls {host}:{port}',
    'certificate {host} port {port}',
    'openssl s_client -connect {host}:{port}',
    'openssl s_client {host}:{port}',
  ],
  screen: 'list',
});

const ASK_ROW = phraseItemId(CERTIFICATE.id, 'ask');

export interface CertificateDeps {
  /** Shakes hands with a host and reads its certificate. It rejects with
   *  a short `code` where it couldn't. */
  read: (
    host: string,
    port: number,
    timeoutMs: number,
  ) => Promise<CertificateFacts>;
  now: () => number;
  /** Writes a moment as a date, as the person reads dates. */
  day: (at: number) => string;
  views: Pick<Views, 'push' | 'patch'>;
  /** Told of each page as it is shown or dropped, for tests. */
  shown?: (done: Promise<void>) => void;
}

/** What is said where the host couldn't be asked, by why. */
export function unreachedText(code: unknown, host: string, port: number) {
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `No site called ${host} was found.`;
    case 'ECONNREFUSED':
      return `${host} isn’t taking connections on port ${port}.`;
    case 'ETIMEDOUT':
      return `${host} took too long to answer.`;
    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
      return `${host} can’t be reached from this network.`;
    default:
      return `${host} didn’t show a certificate on port ${port}.`;
  }
}

export const certificateFeature = (deps: CertificateDeps): PhraseFeature => ({
  rows: ({ blanks }) => {
    const { host } = blanks;
    if (host === undefined) return [];
    const port = blanks.port ?? CERTIFICATE_PORT;
    return [
      {
        id: ASK_ROW,
        source: 'phrase',
        title: `Certificate of ${host}${port === CERTIFICATE_PORT ? '' : `:${port}`}`,
        subtitle: 'Who issued it, and how many days are left',
        command: certificateCommand(host, port),
        actions: ['run'],
      },
    ];
  },
  run: (_run, { blanks }): RunResult => {
    const { host } = blanks;
    if (host === undefined) throw new Error('Not an action for this row');
    const port = blanks.port ?? CERTIFICATE_PORT;
    return readPage(
      deps.views,
      {
        title: `${host}’s Certificate`,
        reading: `Asking ${host}…`,
        failed: 'It couldn’t be asked just now.',
      },
      async (): Promise<PageRead> => {
        let facts: CertificateFacts;
        try {
          facts = await deps.read(host, port, CERTIFICATE_LIMIT_MS);
        } catch (error) {
          return sentence(
            unreachedText((error as { code?: unknown }).code, host, port),
          );
        }
        const said = certificateSaid(host, facts, deps.now(), deps.day);
        return {
          title: said.title,
          ...sentence(said.text),
          metadata: said.metadata,
        };
      },
      deps.shown,
    );
  },
});
