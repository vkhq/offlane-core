// Saved signatures as methods. Each needs `signatures`, which only Offlane's
// own app may hold: a signature is the person's, and no AI app may read,
// add or remove one. What a caller sends is untrusted; the store checks it
// all, as it did before. This file imports no Electron, so the core can
// carry it as it is.
import type { SignatureInfo, SignatureList } from '../../shared/pdf/signatures';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { SignatureStore } from '../pdf/signatures';

export type SignatureMethodsDeps = {
  store: Pick<SignatureStore, 'list' | 'picture' | 'add' | 'remove'>;
};

/**
 * Params that are an object holding at most `name`, given on as it came.
 * Anything else, or any other field, is refused, so a caller can't hide
 * data in a call.
 */
function field(name?: string) {
  return (raw: unknown): unknown => {
    const given = raw ?? {};
    const proto =
      typeof given === 'object' ? Object.getPrototypeOf(given) : undefined;
    if (proto !== Object.prototype && proto !== null) {
      throw new Error('Invalid request');
    }
    const object = given as Record<string, unknown>;
    if (Object.keys(object).some((key) => key !== name)) {
      throw new Error('Invalid request');
    }
    return name === undefined ? undefined : object[name];
  };
}

export function signatureMethods(
  deps: SignatureMethodsDeps,
): Method<unknown, unknown>[] {
  const { store } = deps;
  const methods = [
    defineMethod({
      name: 'signatures.list',
      scope: 'signatures',
      params: field(),
      run: (): Promise<SignatureList> => store.list(),
    }),
    // A picture as a data: URL, for a page to show.
    defineMethod({
      name: 'signatures.picture',
      scope: 'signatures',
      params: field('id'),
      run: (_ctx, id): Promise<string> => store.picture(id),
    }),
    // Its picture is a PNG as base64 text, as a client sends only JSON; the
    // bytes themselves are taken from a caller in this process.
    defineMethod({
      name: 'signatures.add',
      scope: 'signatures',
      params: field('signature'),
      run: (_ctx, signature): Promise<SignatureInfo> => store.add(signature),
    }),
    defineMethod({
      name: 'signatures.remove',
      scope: 'signatures',
      params: field('id'),
      run: (_ctx, id): Promise<SignatureList> => store.remove(id),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds the saved signatures' methods to `registry`. */
export function addSignatureMethods(
  registry: Registry,
  deps: SignatureMethodsDeps,
): void {
  for (const method of signatureMethods(deps)) registry.add(method);
}
