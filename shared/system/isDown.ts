// SPDX-License-Identifier: GPL-3.0-or-later
// Is It Down: "is example.com down". Only the host typed is contacted, once
// its row is run, and only at its own secure address, with redirects not
// followed, so no other site is ever asked. The host is read by Look Up's
// own reader, so it is only ever a host's name or an address, passed to
// curl as the last argument of its own. What curl ends with says whether
// the site answered, how fast, and, with whether this Mac is on a network
// at all, whether it is the site or the person's own connection. No
// Electron, Node or React imports.
import { isIpv6 } from './lookUp';

export const CURL_FILE = '/usr/bin/curl';
/** How long the site has to answer, as curl is told. */
export const IS_DOWN_SECONDS = 10;
/** And how long curl may take, with room to start and end. */
export const IS_DOWN_LIMIT_MS = 15_000;
/** All it prints is a short line. */
export const IS_DOWN_MAX_BYTES = 4096;
/** An answer slower than this is said to be slow. */
export const SLOW_SECONDS = 3;

/** The one address asked: the host's own home page, over HTTPS. */
export const isDownUrl = (host: string): string =>
  `https://${isIpv6(host) ? `[${host}]` : host}/`;

/**
 * curl, by its full path: it reads no settings file of the person's (-q,
 * which must come first), takes the address as it is (-g), asks only for
 * the headers (-I), prints only the answer's status and how long it took,
 * gives up after IS_DOWN_SECONDS, and speaks only HTTPS.
 */
export function isDownProgram(host: string): { file: string; args: string[] } {
  return {
    file: CURL_FILE,
    args: [
      '-q',
      '-g',
      '-s',
      '-I',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code} %{time_total}',
      '--max-time',
      String(IS_DOWN_SECONDS),
      '--proto',
      '=https',
      isDownUrl(host),
    ],
  };
}

/** The terminal command it stands for, as the footer shows it. */
export const isDownCommand = (host: string): string =>
  `curl -sI ${isDownUrl(host)}`;

/** What came of asking. */
export type IsDownState =
  /** It answered. */
  | 'up'
  /** It answered, slowly. */
  | 'slow'
  /** It answered with its server's own error. */
  | 'error'
  /** Nothing answered, though this Mac is on a network. */
  | 'down'
  /** Its name has no address. */
  | 'no-name'
  /** It answered, but its secure connection failed. */
  | 'secure'
  /** This Mac isn't on a network: it is the person's end. */
  | 'offline'
  /** Something else went wrong. */
  | 'unknown';

export interface IsDownVerdict {
  state: IsDownState;
  /** Its answer's HTTP status, where it gave one. */
  status?: number;
  /** How long it took, in seconds, where it answered. */
  seconds?: number;
  /** curl's exit status, where nothing answered. */
  code?: number;
}

/** curl's exit statuses for a secure connection that failed. */
const SECURE_CODES = new Set([
  35, 51, 53, 54, 58, 59, 60, 64, 66, 77, 80, 83, 90, 91,
]);

/**
 * What curl's line and exit status say: "200 0.231" is an answer, and
 * "000" with an exit status is none. `online` is whether this Mac has an
 * address on a network, which tells the person's end from the site's.
 */
export function readIsDown(
  stdout: string,
  code: number,
  online: boolean,
): IsDownVerdict {
  const found = /^(\d{3}) (\d+(?:\.\d+)?)$/.exec(stdout.trim());
  const status = found ? Number(found[1]) : 0;
  const seconds = found ? Number(found[2]) : undefined;
  if (status > 0 && seconds !== undefined) {
    if (status >= 500) return { state: 'error', status, seconds };
    return {
      state: seconds > SLOW_SECONDS ? 'slow' : 'up',
      status,
      seconds,
    };
  }
  if (!online) return { state: 'offline', code };
  if (code === 6) return { state: 'no-name', code };
  if (code === 7 || code === 28 || code === 52 || code === 56) {
    return { state: 'down', code };
  }
  if (SECURE_CODES.has(code)) return { state: 'secure', code };
  return { state: 'unknown', code };
}

/** Seconds as they are said: "0.23 s". */
const secondsText = (seconds: number) =>
  `${seconds < 10 ? seconds.toFixed(2) : seconds.toFixed(0)} s`;

/** What is said of a verdict: a title, and a sentence that says whose end
 *  it is. */
export function isDownSaid(
  host: string,
  verdict: IsDownVerdict,
): { title: string; text: string } {
  const took = verdict.seconds !== undefined && secondsText(verdict.seconds);
  switch (verdict.state) {
    case 'up':
      return {
        title: `${host} Is Up`,
        text: `It answered in ${took}. If it doesn’t work for you, the problem is in your browser or your account, not the site.`,
      };
    case 'slow':
      return {
        title: `${host} Is Slow`,
        text: `It answered, but took ${took}.`,
      };
    case 'error':
      return {
        title: `${host} Has a Problem`,
        text: `It answered with an error from its own server (${verdict.status}). It’s the site, not you.`,
      };
    case 'down':
      return {
        title: `${host} Looks Down`,
        text:
          verdict.code === 28
            ? `It didn’t answer within ${IS_DOWN_SECONDS} seconds. Your Mac is on a network, so it’s most likely the site.`
            : 'Nothing answered at its address. Your Mac is on a network, so it’s most likely the site.',
      };
    case 'no-name':
      return {
        title: `${host} Wasn’t Found`,
        text: 'No address was found for its name. Check how it’s spelt; if it’s right, its name has stopped working.',
      };
    case 'secure':
      return {
        title: `${host} Isn’t Secure`,
        text: 'It answered, but its secure connection failed: its certificate may have run out, or something between you and it is in the way.',
      };
    case 'offline':
      return {
        title: 'You’re Offline',
        text: 'Your Mac isn’t on a network, so it’s your end, not the site. Check Wi-Fi.',
      };
    case 'unknown':
      return {
        title: `${host} Couldn’t Be Reached`,
        text: 'It couldn’t be reached, and why isn’t clear. Try again in a moment.',
      };
  }
}
