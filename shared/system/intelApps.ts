// SPDX-License-Identifier: GPL-3.0-or-later
// Intel Apps: the apps that aren't built for Apple silicon, and so run only
// through Rosetta, which macOS is to stop offering. Which chips a program is
// built for is read from the start of its file, as `lipo -archs` reads it:
// a universal file lists each chip it holds, and any other names one.
// Nothing is run for it. No Electron, Node or React imports.

/** As much of a program's start as is read: room for every part a
 *  universal file lists. */
export const HEADER_BYTES = 4096;

export type Arch = 'arm64' | 'x86_64' | 'i386' | 'ppc' | 'other';

const CPU_ABI64 = 0x01000000;
const CPU_X86 = 7;
const CPU_ARM = 12;
const CPU_PPC = 18;

function archOf(cputype: number): Arch {
  const base = cputype & ~CPU_ABI64;
  const wide = (cputype & CPU_ABI64) !== 0;
  if (base === CPU_ARM && wide) return 'arm64';
  if (base === CPU_X86) return wide ? 'x86_64' : 'i386';
  if (base === CPU_PPC) return 'ppc';
  return 'other';
}

/**
 * The chips a program is built for, from the start of its file; null when
 * it isn't a program macOS runs this way (a script, or something else). A
 * universal file's count is kept small, so another kind of file that starts
 * the same way (Java's) isn't read as one.
 */
export function archsOf(header: Uint8Array): Arch[] | null {
  if (header.length < 8) return null;
  const view = new DataView(header.buffer, header.byteOffset, header.length);
  const big = view.getUint32(0, false);
  if (big === 0xcafebabe || big === 0xcafebabf) {
    const count = view.getUint32(4, false);
    const size = big === 0xcafebabe ? 20 : 32;
    if (count === 0 || count > 16 || 8 + count * size > header.length) {
      return null;
    }
    const archs = new Set<Arch>();
    for (let at = 0; at < count; at += 1) {
      archs.add(archOf(view.getInt32(8 + at * size, false)));
    }
    return [...archs];
  }
  const little = view.getUint32(0, true);
  if (little === 0xfeedface || little === 0xfeedfacf) {
    return [archOf(view.getInt32(4, true))];
  }
  if (big === 0xfeedface || big === 0xfeedfacf) {
    return [archOf(view.getInt32(4, false))];
  }
  return null;
}

/** What an app's chips mean on a Mac with Apple silicon. */
export type AppChips =
  /** Built for Apple silicon. */
  | 'native'
  /** Built only for Intel's 64-bit chips: it runs through Rosetta. */
  | 'intel'
  /** Built for nothing that runs on a Mac today. */
  | 'old';

export function appChips(archs: readonly Arch[]): AppChips {
  if (archs.includes('arm64')) return 'native';
  if (archs.includes('x86_64')) return 'intel';
  return 'old';
}

/** Whether an app is one of macOS's own, which are always built for every
 *  chip it runs on: it isn't looked at. */
export const isSystemApp = (path: string): boolean =>
  path.startsWith('/System/');
