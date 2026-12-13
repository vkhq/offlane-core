// SPDX-License-Identifier: GPL-3.0-or-later
// A site's certificate, read by shaking hands with it over TLS: only the
// host typed is contacted, on the port given, and nothing is sent once the
// handshake is done; the connection is closed at once. A certificate that
// isn't trusted is read all the same, with why, so it can be shown. No
// Electron import, so unit tests load it.
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls';

import {
  type CertificateFacts,
  dateIn,
  nameIn,
} from '../../shared/system/certificate';
import { isIpv4, isIpv6 } from '../../shared/system/lookUp';

/** Why a certificate couldn't be read, by a short code only. */
export class CertificateError extends Error {
  constructor(readonly code: string) {
    super(`The certificate couldn’t be read (${code})`);
  }
}

/** Shakes hands with a host; what `node:tls` does, passed in for tests. */
export type Connect = typeof tlsConnect;

/**
 * The certificate a host shows on a port. It rejects with a
 * CertificateError where the host couldn't be reached, didn't shake hands
 * in time, or showed none.
 */
export function readCertificate(
  host: string,
  port: number,
  timeoutMs: number,
  connect: Connect = tlsConnect,
): Promise<CertificateFacts> {
  return new Promise((resolve, reject) => {
    const options: ConnectionOptions = {
      host,
      port,
      // The name is sent only for a name: an address can't be one.
      ...(!isIpv4(host) && !isIpv6(host) && { servername: host }),
      // It is shown whether or not it is trusted; nothing is sent over it.
      rejectUnauthorized: false,
    };
    let done = false;
    const socket = connect(options);
    const finish = (outcome: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      outcome();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new CertificateError('ETIMEDOUT')));
    }, timeoutMs);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate(false);
      if (!cert || Object.keys(cert).length === 0) {
        finish(() => reject(new CertificateError('NO_CERTIFICATE')));
        return;
      }
      const problem = socket.authorizationError;
      const facts: CertificateFacts = {
        subject: nameIn(cert.subject),
        issuer: nameIn(cert.issuer),
        from: dateIn(cert.valid_from),
        until: dateIn(cert.valid_to),
        altNames: cert.subjectaltname ?? null,
        trusted: socket.authorized,
        problem:
          problem === undefined || problem === null
            ? null
            : String((problem as { code?: unknown }).code ?? problem),
      };
      finish(() => resolve(facts));
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(() =>
        reject(new CertificateError(String(error.code ?? 'FAILED'))),
      );
    });
  });
}
