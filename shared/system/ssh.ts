// SPDX-License-Identifier: GPL-3.0-or-later
// The person's SSH settings, as two commands read them. Servers I Know
// takes only the names in ~/.ssh/config's Host lines, with the address,
// user and port each names, and opens one in Terminal by its name. Copy My
// SSH Key takes only a ".pub" file whose whole text reads as one public
// key: never a private key, whatever its file is called, and never any
// other file. No Electron, Node or React imports.

/** The folder, under the person's home. */
export const SSH_FOLDER = '.ssh';
/** The most of a file read: a public key, or a settings file, is far
 *  less. */
export const MAX_SSH_FILE = 64 * 1024;

// ---- Servers I Know

/** One host named in the settings. */
export interface SshHost {
  /** The name it is known by: "staging". */
  name: string;
  /** What it stands for, where the settings say: its address, its user
   *  and its port. */
  address?: string;
  user?: string;
  port?: string;
}

/** A host's name as it may be opened: letters, digits, dots, dashes and
 *  underscores, never starting with "-". */
const SERVER = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,62}$/;

/** Words after "ssh" that mean something else. */
const NOT_SERVERS = new Set([
  'key',
  'keys',
  'keygen',
  'config',
  'agent',
  'add',
  'copy-id',
]);

/** The {server} blank: a host's name as it may be opened. */
export function readServer(text: string): string | null {
  return SERVER.test(text) && !NOT_SERVERS.has(text.toLowerCase())
    ? text
    : null;
}

/** A value as the settings write it: in quotes or not, with nothing
 *  after it but a comment. */
const valueOf = (text: string) => text.trim().replace(/^"(.*)"$/, '$1');

/**
 * The hosts the settings name, each once, in the order they are written.
 * A name with a pattern in it ("*", "?", "!") stands for many and is left
 * out, as is any name that couldn't be opened safely. Settings pulled in
 * with Include are not followed.
 */
export function readSshHosts(text: string): SshHost[] {
  const hosts: SshHost[] = [];
  let block: SshHost[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const found = /^(\w+)(?:\s*=\s*|\s+)(.*)$/.exec(line);
    if (!found) continue;
    const keyword = found[1].toLowerCase();
    const value = found[2].replace(/\s+#.*$/, '');
    if (keyword === 'host') {
      block = [];
      for (const name of value.split(/\s+/).map(valueOf)) {
        if (/[*?!]/.test(name) || !readServer(name)) continue;
        if (hosts.some((one) => one.name === name)) continue;
        const host: SshHost = { name };
        hosts.push(host);
        block.push(host);
      }
      continue;
    }
    if (keyword === 'match') {
      block = [];
      continue;
    }
    const field =
      keyword === 'hostname'
        ? 'address'
        : keyword === 'user'
          ? 'user'
          : keyword === 'port'
            ? 'port'
            : null;
    if (!field) continue;
    const said = valueOf(value).slice(0, 253);
    if (said === '') continue;
    // The first value given is the one ssh uses.
    for (const host of block) host[field] ??= said;
  }
  return hosts;
}

/** What a host's row says under its name: "deploy@10.0.0.5:2222". */
export function hostText(host: SshHost): string {
  const at = host.address ?? host.name;
  return `${host.user ? `${host.user}@` : ''}${at}${host.port ? `:${host.port}` : ''}`;
}

/** The address Terminal opens a host by: ssh, by its name, so that its
 *  settings apply. Null for a name that couldn't be opened safely. */
export const sshUrl = (name: string): string | null =>
  readServer(name) ? `ssh://${name}` : null;

// ---- Copy My SSH Key

/** The kinds of public key. */
const KEY_KINDS = [
  'ssh-ed25519',
  'sk-ssh-ed25519@openssh.com',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ecdsa-sha2-nistp256@openssh.com',
  'ssh-rsa',
  'ssh-dss',
];

/** Whether a file is named as public keys are: ending in ".pub". */
export const isPublicKeyName = (file: string): boolean =>
  /^[\w@+-][\w.@+-]{0,99}\.pub$/.test(file);

/**
 * The public key a file's text holds, or null: its whole text must be one
 * line of a known kind, its key in base64, with a comment after it or not.
 * A private key, or anything else, is never one.
 */
export function readPublicKey(
  text: string,
): { kind: string; key: string } | null {
  const key = text.replace(/\r?\n$/, '');
  if (key.length > 16 * 1024 || /[\r\n]/.test(key) || /PRIVATE/i.test(key)) {
    return null;
  }
  const found =
    // oxlint-disable-next-line no-control-regex
    /^(\S+) (AAAA[A-Za-z0-9+/]+={0,3})(?: [^\u0000-\u001f]{0,500})?$/.exec(key);
  if (!found || !KEY_KINDS.includes(found[1])) return null;
  return { kind: found[1], key };
}

/** A key's kind as it is said: "Ed25519". */
export function keyKindText(kind: string): string {
  if (kind.includes('ed25519'))
    return kind.startsWith('sk-') ? 'Ed25519 Security Key' : 'Ed25519';
  if (kind.includes('ecdsa'))
    return kind.startsWith('sk-') ? 'ECDSA Security Key' : 'ECDSA';
  if (kind === 'ssh-rsa') return 'RSA';
  return 'DSA';
}

/** The order keys are offered in: the newest kinds first. */
export const keyRank = (kind: string): number => {
  const at = KEY_KINDS.indexOf(kind);
  return at < 0 ? KEY_KINDS.length : at;
};
