// SPDX-License-Identifier: GPL-3.0-or-later
// What the log may say of an error met while checking who a client is or
// keeping a secret: its code or its name, never its message. A message can
// hold a path, and an error made around a secret could hold anything of it,
// so only what is short and of a known shape is ever written down.

/** A status from macOS (a whole number) is a code as it is. */
const isNumberCode = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);

/** A code as Node writes them: ENOENT, ERR_INVALID_ARG_TYPE. Capitals only,
 *  so nothing written in hex or base64 could pass for one. */
const TEXT_CODE = /^[A-Z][A-Z0-9_]{1,39}$/;

/** An error's name, when it says more than that it is an error. */
const NAME = /^[A-Za-z]{1,40}$/;

/**
 * What to add to a log line about `error`, with a space before it: its code
 * in brackets (the Keychain's status, or Node's code for a file error),
 * else its name when it has one of its own, else nothing.
 */
export function failureNote(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  let code: unknown;
  let name: unknown;
  try {
    ({ code, name } = error as { code?: unknown; name?: unknown });
  } catch {
    // Reading it threw: nothing can be said of it.
    return '';
  }
  if (isNumberCode(code)) return ` (code ${code})`;
  if (typeof code === 'string' && TEXT_CODE.test(code))
    return ` (code ${code})`;
  if (typeof name === 'string' && name !== 'Error' && NAME.test(name)) {
    return ` (${name})`;
  }
  return '';
}
