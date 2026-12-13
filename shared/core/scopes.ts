// What a caller may do, by name. Every method states exactly one of these,
// and a caller holds a fixed set of them. The names are plain and fixed, with
// no wildcards, so that a grant always says in full what it allows.

export const scopes = [
  /** Tool list, options, what this Mac can run, toolkit and engine status. */
  'catalog.read',
  /** Run a tool. */
  'tools.run',
  /** List, follow, cancel and read the outputs of the caller's own jobs. */
  'jobs.own',
  /** The same for everyone's jobs. */
  'jobs.all',
  /** Name input files by path, inside folders the person granted. */
  'files.granted',
  /** Saved-file tokens, files added to History, paths from the app's dialogs. */
  'files.tokens',
  /** Look up and download links. */
  'downloads',
  /** History: list, get, save, remove, clear. */
  'history',
  /** Read and change settings and tool settings. */
  'settings',
  /** Install, cancel, remove and update toolkits and engine parts. */
  'toolkits',
  /** Report, clear and erase what Offlane keeps on disk. */
  'storage',
  /** Open, read and picture PDFs. */
  'pdf.docs',
  /** Saved signatures. */
  'signatures',
  /** Create, change and revoke grants and keys; read the audit log. */
  'grants.manage',
  /** Ask how the core is, stop it or restart it; make a diagnostics file
   *  of its logs, and open feedback as an email. */
  'core.control',
  /** The launcher: search, actions, clipboard history, snippets, scripts. */
  'launcher',
  /** Sharing anonymous usage data: the person's answer, and what is sent. */
  'usage',
  /** The person's Offlane account: signing in and out, and who is signed in. */
  'account',
  /** Offlane's actions in Shortcuts: recipes and tools run on files handed
   *  over as bytes, and their results handed back, nothing more. */
  'shortcuts',
] as const;

export type Scope = (typeof scopes)[number];

export const isScope = (value: unknown): value is Scope =>
  typeof value === 'string' && (scopes as readonly string[]).includes(value);

/**
 * The scopes an access key for an AI app or the command line may ever hold.
 * Everything else (History, settings, toolkits, storage, saved-file tokens,
 * the launcher's data, usage sharing, the person's account, grants and the core itself) stays with first-party
 * clients, whatever a grant asks for.
 */
export const grantableScopes: readonly Scope[] = [
  'catalog.read',
  'tools.run',
  'jobs.own',
  'files.granted',
  'downloads',
];

/** What a new grant holds until the person changes it: downloads stay off. */
export const grantDefaultScopes: readonly Scope[] = [
  'catalog.read',
  'tools.run',
  'jobs.own',
  'files.granted',
];
