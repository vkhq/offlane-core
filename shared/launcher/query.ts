// What a query asks to be searched. No Electron, Node or React imports, so
// main, the launcher page and the unit tests all load it.

/** One kind of thing to search, instead of everything. */
export type Scope = 'outputs' | 'files' | 'apps' | 'clipboard';

const SCOPES: Record<string, Scope> = {
  o: 'outputs',
  f: 'files',
  a: 'apps',
  c: 'clipboard',
};

/** A query starting with "o ", "f " or "a " searches only Offlane's recent
 *  outputs, files or apps, for the text after it; and "c " clipboard history,
 *  while it is on. */
export function parseScope(
  query: string,
  { clipboard = false }: { clipboard?: boolean } = {},
): {
  scope: Scope | null;
  text: string;
} {
  const match = (clipboard ? /^([ofac])\s(.*)$/is : /^([ofa])\s(.*)$/is).exec(
    query,
  );
  if (!match) return { scope: null, text: query };
  return { scope: SCOPES[match[1].toLowerCase()], text: match[2] };
}
