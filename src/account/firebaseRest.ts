// SPDX-License-Identifier: GPL-3.0-or-later
// The few calls the account needs from Firebase, made over its REST API:
// trading a custom token for a session, refreshing that session, looking
// the signed-in person up, and reading and writing their own documents in
// Firestore. `fetch` and every base address are passed in, so a local
// emulator or a fake stands in for the real service and tests never touch
// the network.
//
// Tokens go out in a request's body or its Authorization header and come
// back in an answer's body, and nowhere else. A failure is turned into one
// of four kinds with a fixed sentence: nothing of the request, the answer
// or the network's own error is kept, as any of them can quote a token or
// the address it was sent to.
import {
  type FirestoreFields,
  fromFirestoreFields,
  toFirestoreFields,
} from './firestoreValue';

/** The part of `fetch` that is used. */
export type RestFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: 'error';
    signal: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}>;

/** Where the calls go, and as which project. */
export type FirebaseRestConfig = {
  fetch: RestFetch;
  /** The project's web API key. It is public by design: it names the
   *  project and grants nothing on its own. */
  apiKey: string;
  projectId: string;
  /** The sign-in service, up to and including its version (`…/v1`). */
  identityBase: string;
  /** The token service, up to and including its version (`…/v1`). */
  tokenBase: string;
  /** Firestore, up to and including its version (`…/v1`). */
  firestoreBase: string;
  /** A request with no answer in this long has failed. */
  timeoutMs?: number;
};

/** The services' own addresses, for a build that talks to the real ones. */
export const IDENTITY_BASE = 'https://identitytoolkit.googleapis.com/v1';
export const TOKEN_BASE = 'https://securetoken.googleapis.com/v1';
export const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';

/** How long a request may take unless the config says otherwise. */
export const TIMEOUT_MS = 15_000;

/** What went wrong, as the account's state needs to know it. */
export type AccountErrorKind =
  | 'signInAgain'
  | 'offline'
  | 'throttled'
  | 'other';

const MESSAGES: Record<AccountErrorKind, string> = {
  signInAgain: 'Sign in again to keep using your account.',
  offline: 'The account service could not be reached. Check your connection.',
  throttled: 'Too many tries. Wait a little, then try again.',
  other: 'Something went wrong with your account. Try again.',
};

/** A failed call. Its message is one of four fixed sentences. `code` is the
 *  service's own word for the failure (`TOKEN_EXPIRED`, `PERMISSION_DENIED`)
 *  where it sent one, and `status` the HTTP status where there was an
 *  answer, so a caller can tell cases apart without any free text. */
export class AccountRestError extends Error {
  readonly kind: AccountErrorKind;
  readonly code: string | null;
  readonly status: number | null;

  constructor(
    kind: AccountErrorKind,
    code: string | null = null,
    status: number | null = null,
  ) {
    super(MESSAGES[kind]);
    this.name = 'AccountRestError';
    this.kind = kind;
    this.code = code;
    this.status = status;
  }
}

/** The codes that mean the session is over and the person must sign in
 *  again: no retry will bring it back. */
const SIGN_IN_AGAIN: ReadonlySet<string> = new Set([
  'TOKEN_EXPIRED',
  'USER_DISABLED',
  'USER_NOT_FOUND',
  'INVALID_REFRESH_TOKEN',
]);

/** The codes that mean "slow down", beside HTTP's own 429. */
const THROTTLED: ReadonlySet<string> = new Set([
  'TOO_MANY_ATTEMPTS_TRY_LATER',
  'QUOTA_EXCEEDED',
  'RESOURCE_EXHAUSTED',
]);

/** A service's word for a failure: capitals, digits and underscores only.
 *  The sign-in service puts it at the start of `message`, sometimes with a
 *  colon and a sentence after it. */
const CODE_AT_START = /^([A-Z][A-Z0-9_]{2,63})(?:\s*:|$)/;
const CODE_ALONE = /^[A-Z][A-Z0-9_]{2,63}$/;

/** The failure's code in an error answer's body, or null. Only a word of
 *  the shape above is taken, so no sentence the service wrote, and nothing
 *  it might quote back, travels with the error. */
export function errorCodeOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const error: unknown = (body as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return null;
  const { message, status } = error as { message?: unknown; status?: unknown };
  if (typeof message === 'string') {
    const found = CODE_AT_START.exec(message);
    if (found !== null) return found[1];
  }
  // Firestore writes a sentence in `message` and its code in `status`.
  if (typeof status === 'string' && CODE_ALONE.test(status)) return status;
  return null;
}

/** Which of the four kinds an error answer is. */
export function errorKindOf(
  status: number,
  code: string | null,
): AccountErrorKind {
  if (code !== null && SIGN_IN_AGAIN.has(code)) return 'signInAgain';
  if (status === 429 || (code !== null && THROTTLED.has(code)))
    return 'throttled';
  return 'other';
}

type Request = {
  method: 'GET' | 'POST' | 'PATCH';
  url: string;
  headers?: Record<string, string>;
  body?: string;
};

/** Sends one request and gives its answer's JSON. Every way it can fail
 *  ends as an AccountRestError; the error `fetch` threw is dropped, not
 *  kept as a cause, as it can name the address and so the key in it. */
async function send(
  config: FirebaseRestConfig,
  request: Request,
): Promise<{ status: number; body: unknown }> {
  let status: number;
  let ok: boolean;
  let raw: string;
  try {
    const response = await config.fetch(request.url, {
      method: request.method,
      headers: request.headers ?? {},
      ...(request.body === undefined ? {} : { body: request.body }),
      // An answer that points elsewhere is refused, so a token is never
      // sent on to an address that wasn't asked.
      redirect: 'error',
      signal: AbortSignal.timeout(config.timeoutMs ?? TIMEOUT_MS),
    });
    ({ status, ok } = response);
    raw = await response.text();
  } catch {
    throw new AccountRestError('offline');
  }
  let body: unknown;
  try {
    body = raw === '' ? null : JSON.parse(raw);
  } catch {
    body = undefined;
  }
  if (!ok) {
    const code = errorCodeOf(body);
    throw new AccountRestError(errorKindOf(status, code), code, status);
  }
  if (body === undefined) throw new AccountRestError('other', null, status);
  return { status, body };
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** An answer's field as a non-empty string, or the answer is refused. */
function text(body: unknown, key: string): string {
  const value: unknown =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>)[key]
      : undefined;
  if (typeof value !== 'string' || value === '')
    throw new AccountRestError('other');
  return value;
}

/** An answer's lifetime in seconds. The services send it as text. */
function seconds(body: unknown, key: string): number {
  const value = text(body, key);
  if (!/^\d{1,9}$/.test(value) || Number(value) === 0)
    throw new AccountRestError('other');
  return Number(value);
}

/** A token to send: any other value is refused before a request is made. */
function token(value: unknown): string {
  if (typeof value !== 'string' || value === '')
    throw new AccountRestError('other');
  return value;
}

const keyed = (config: FirebaseRestConfig, url: string): string =>
  `${url}?key=${encodeURIComponent(config.apiKey)}`;

/** A fresh session: the ID token that proves who is signed in for
 *  `expiresIn` seconds, and the refresh token that gets the next one. */
export type SessionTokens = {
  idToken: string;
  refreshToken: string;
  expiresIn: number;
};

/** Trades the custom token a finished sign-in gave for a session. */
export async function signInWithCustomToken(
  config: FirebaseRestConfig,
  customToken: string,
): Promise<SessionTokens> {
  const { body } = await send(config, {
    method: 'POST',
    url: keyed(config, `${config.identityBase}/accounts:signInWithCustomToken`),
    headers: JSON_HEADERS,
    body: JSON.stringify({
      token: token(customToken),
      returnSecureToken: true,
    }),
  });
  return {
    idToken: text(body, 'idToken'),
    refreshToken: text(body, 'refreshToken'),
    expiresIn: seconds(body, 'expiresIn'),
  };
}

/** A refreshed session, and whose it is. The refresh token can change, so
 *  the one given back replaces the one that was sent. */
export type RefreshedTokens = SessionTokens & { uid: string };

/** Gets a new ID token for a refresh token. A `signInAgain` error means the
 *  refresh token is no longer good and must be forgotten. */
export async function refresh(
  config: FirebaseRestConfig,
  refreshToken: string,
): Promise<RefreshedTokens> {
  const { body } = await send(config, {
    method: 'POST',
    url: keyed(config, `${config.tokenBase}/token`),
    // The token service takes a form, not JSON.
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: token(refreshToken),
    }).toString(),
  });
  return {
    idToken: text(body, 'id_token'),
    refreshToken: text(body, 'refresh_token'),
    expiresIn: seconds(body, 'expires_in'),
    uid: text(body, 'user_id'),
  };
}

/** The signed-in person, as the sign-in service knows them. */
export type AccountUser = {
  uid: string;
  email: string | null;
  name: string | null;
  emailVerified: boolean;
};

const textOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

/** Looks up the person an ID token belongs to. */
export async function lookup(
  config: FirebaseRestConfig,
  idToken: string,
): Promise<AccountUser> {
  const { body } = await send(config, {
    method: 'POST',
    url: keyed(config, `${config.identityBase}/accounts:lookup`),
    headers: JSON_HEADERS,
    body: JSON.stringify({ idToken: token(idToken) }),
  });
  const users: unknown = (body as { users?: unknown } | null)?.users;
  const user: unknown = Array.isArray(users) ? users[0] : undefined;
  if (typeof user !== 'object' || user === null)
    throw new AccountRestError('other');
  const found = user as Record<string, unknown>;
  return {
    uid: text(found, 'localId'),
    email: textOrNull(found.email),
    name: textOrNull(found.displayName),
    emailVerified: found.emailVerified === true,
  };
}

/** A field's name in an update mask: a plain name, or plain names joined by
 *  dots for a field inside a map. Names that would need quoting are refused,
 *  as the account's documents have none. */
const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/** A document's path (`users/abc`, `users/abc/devices/def`) made safe for
 *  an address: a collection and an id, any number of times, each part
 *  encoded. A part that could step out of the path is refused. */
export function documentPath(path: string): string {
  const parts = typeof path === 'string' ? path.split('/') : [];
  const bad = (part: string) =>
    part === '' || part === '.' || part === '..' || part.length > 1500;
  if (parts.length === 0 || parts.length % 2 !== 0 || parts.some(bad))
    throw new AccountRestError('other');
  return parts.map(encodeURIComponent).join('/');
}

/** The project's documents, as Firestore names them. */
const documentsName = (config: FirebaseRestConfig): string =>
  `projects/${encodeURIComponent(config.projectId)}/databases/(default)/documents`;

const bearer = (idToken: string): Record<string, string> => ({
  Authorization: `Bearer ${token(idToken)}`,
});

/** Reads one document as a plain object, or null where there is none. The
 *  ID token goes as the bearer, so Firestore's rules decide what is read. */
export async function getDocument(
  config: FirebaseRestConfig,
  path: string,
  idToken: string,
): Promise<Record<string, unknown> | null> {
  const url = `${config.firestoreBase}/${documentsName(config)}/${documentPath(path)}`;
  let body: unknown;
  try {
    ({ body } = await send(config, {
      method: 'GET',
      url,
      headers: bearer(idToken),
    }));
  } catch (error) {
    // Only Firestore's own "no such document" counts: a 404 from a wrong
    // address must not read as an empty account.
    if (error instanceof AccountRestError && error.code === 'NOT_FOUND')
      return null;
    throw error;
  }
  try {
    // A document with no fields is sent with no `fields` at all.
    return fromFirestoreFields(
      (body as { fields?: unknown } | null)?.fields ?? {},
    );
  } catch {
    throw new AccountRestError('other');
  }
}

/** What to write, and how. */
export type DocumentPatch = {
  /** The fields to write, as plain values. */
  fields: Record<string, unknown>;
  /** The fields this write may touch. One named here and missing from
   *  `fields` is removed; every field not named is left as it is. */
  updateMask: readonly string[];
  /** Fields the server sets to its own time as it writes. Rules that ask
   *  for a server timestamp accept nothing else. */
  serverTimestamps?: readonly string[];
  /** Write only if the document is there (true) or only if it isn't
   *  (false). Left out, it is made or updated. */
  exists?: boolean;
};

/** Writes the named fields of one document, making it if it isn't there.
 *  A refused precondition or rule is an `other` error with the service's
 *  code (`ALREADY_EXISTS`, `NOT_FOUND`, `PERMISSION_DENIED`). */
export async function patchDocument(
  config: FirebaseRestConfig,
  path: string,
  patch: DocumentPatch,
  idToken: string,
): Promise<void> {
  const safePath = documentPath(path);
  const stamps = patch.serverTimestamps ?? [];
  if (![...patch.updateMask, ...stamps].every((name) => FIELD_PATH.test(name)))
    throw new AccountRestError('other');
  let fields: FirestoreFields;
  try {
    fields = toFirestoreFields(patch.fields);
  } catch {
    throw new AccountRestError('other');
  }
  const headers = { ...JSON_HEADERS, ...bearer(idToken) };
  const documents = `${config.firestoreBase}/${documentsName(config)}`;

  if (stamps.length === 0) {
    const query = new URLSearchParams();
    for (const name of patch.updateMask)
      query.append('updateMask.fieldPaths', name);
    if (patch.exists !== undefined)
      query.append('currentDocument.exists', String(patch.exists));
    const search = query.toString();
    await send(config, {
      method: 'PATCH',
      url: `${documents}/${safePath}${search === '' ? '' : `?${search}`}`,
      headers,
      body: JSON.stringify({ fields }),
    });
    return;
  }

  // A plain PATCH can't ask for the server's time, so a write that needs it
  // goes as a commit of one write, which can.
  await send(config, {
    method: 'POST',
    url: `${documents}:commit`,
    headers,
    body: JSON.stringify({
      writes: [
        {
          update: {
            // A name is not part of an address, so it is not encoded.
            name: `projects/${config.projectId}/databases/(default)/documents/${path}`,
            fields,
          },
          updateMask: { fieldPaths: [...patch.updateMask] },
          updateTransforms: stamps.map((fieldPath) => ({
            fieldPath,
            setToServerValue: 'REQUEST_TIME',
          })),
          ...(patch.exists === undefined
            ? {}
            : { currentDocument: { exists: patch.exists } }),
        },
      ],
    }),
  });
}
