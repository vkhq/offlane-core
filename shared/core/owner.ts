// Whom things belong to: an open PDF, a password ticket, a recording, a run.
// A key names both the connection a caller came on and the page behind it,
// so two connections that happen to use the same page number never share
// anything, and everything a connection owned can be let go of at once when
// it closes. This file imports nothing, so pages, main and the core can all
// use it.

/** Names a caller for the things it owns: "<connection>:<page>". */
export type OwnerKey = string & { readonly __owner: true };

/** The connection the app's own pages use while everything runs in one
 *  process. */
export const LOCAL_CONNECTION = 'local';

/** Letters, digits, `_` and `-`: never a `:`, so a key splits one way only. */
const part = /^[A-Za-z0-9_-]{1,64}$/;

const isPart = (value: string) => part.test(value);

/**
 * The key for `page` on `connection`. A page is a window's number or a name
 * the client chose. Anything that couldn't be told apart once joined, such
 * as an empty part or one holding a `:`, is refused rather than made into a
 * key that might match another caller's.
 */
export function ownerKey(connection: string, page: string | number): OwnerKey {
  const name =
    typeof page === 'number'
      ? Number.isSafeInteger(page) && page >= 0
        ? String(page)
        : ''
      : page;
  if (typeof connection !== 'string' || !isPart(connection)) {
    throw new Error('Not a connection an owner can be named by');
  }
  if (typeof name !== 'string' || !isPart(name)) {
    throw new Error('Not a page an owner can be named by');
  }
  return `${connection}:${name}` as OwnerKey;
}

/** Whether `value` is a well-made key. */
export function isOwnerKey(value: unknown): value is OwnerKey {
  if (typeof value !== 'string') return false;
  const at = value.indexOf(':');
  return at > 0 && isPart(value.slice(0, at)) && isPart(value.slice(at + 1));
}

/** The connection part of `key`. */
export function connectionOf(key: OwnerKey): string {
  return key.slice(0, key.indexOf(':'));
}

/** The page part of `key`, as the client named it. */
export function pageOf(key: OwnerKey): string {
  return key.slice(key.indexOf(':') + 1);
}

/** Whether `a` and `b` came on the same connection. */
export function sameConnection(a: OwnerKey, b: OwnerKey): boolean {
  return connectionOf(a) === connectionOf(b);
}

/** Whether `key` belongs to `connection`. */
export function onConnection(key: OwnerKey, connection: string): boolean {
  return connectionOf(key) === connection;
}

/** The key for one of the app's own pages, by its window's number. */
export const localOwner = (page: number): OwnerKey =>
  ownerKey(LOCAL_CONNECTION, page);
