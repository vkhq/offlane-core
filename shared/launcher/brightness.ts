// SPDX-License-Identifier: GPL-3.0-or-later
// External Display Brightness: each external display's brightness, and its
// contrast where it offers one, read and set over DDC/CI, the standard way
// a Mac talks to a display down its cable. The messages sent and read, the
// display under the pointer, the steps the brightness keys take and the
// words shown are decided here; only the core's native part can reach the
// displays. No Electron, Node or React imports, so the launcher page, the
// core and the unit tests all load it.

export const BRIGHTER_DISPLAY_COMMAND = {
  id: 'command:brighter-display',
  title: 'Brighten Display',
  keywords: ['brightness', 'monitor', 'screen', 'external', 'up', 'lighter'],
} as const;

export const DIMMER_DISPLAY_COMMAND = {
  id: 'command:dimmer-display',
  title: 'Dim Display',
  keywords: ['brightness', 'monitor', 'screen', 'external', 'down', 'darker'],
} as const;

/** The settings a display is asked for by their VCP codes, as the DDC/CI
 *  standard numbers them. */
export const VCP_BRIGHTNESS = 0x10;
export const VCP_CONTRAST = 0x12;
export type VcpCode = typeof VCP_BRIGHTNESS | typeof VCP_CONTRAST;

/** The display's address on its I²C bus, as seven bits, which every
 *  DDC/CI display answers at. */
export const DDC_CHIP = 0x37;
/** The host's own address, sent as the first byte of every message. */
export const DDC_HOST = 0x51;
/** The display's address as written to, which every checksum starts
 *  from. */
const DISPLAY_WRITE = 0x6e;
/** The address a reply's checksum starts from, in the host's stead. */
const REPLY_HOST = 0x50;

const SET_VCP = 0x03;
const GET_VCP = 0x01;
const GET_VCP_REPLY = 0x02;

/** How many bytes a reply to Get VCP Feature takes, from the display's
 *  address to the checksum. */
export const VCP_REPLY_LENGTH = 11;
/** How many bytes are read for one: a few adapters put a byte before it. */
export const VCP_READ_LENGTH = 12;

const xor = (from: number, bytes: readonly number[]) =>
  bytes.reduce((sum, byte) => sum ^ byte, from);

/**
 * The bytes of Set VCP Feature, as written after the host's address: the
 * length, the opcode, the code, the value high byte first, and the
 * checksum, which runs over both addresses too. Values outside 0 to 65535
 * aren't a display's.
 */
export function setVcpPacket(code: VcpCode, value: number): number[] {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new Error('Not a value a display takes');
  }
  const body = [0x84, SET_VCP, code, value >> 8, value & 0xff];
  return [...body, xor(DISPLAY_WRITE ^ DDC_HOST, body)];
}

/** The bytes of Get VCP Feature, as written after the host's address. */
export function getVcpPacket(code: VcpCode): number[] {
  const body = [0x82, GET_VCP, code];
  return [...body, xor(DISPLAY_WRITE ^ DDC_HOST, body)];
}

/** A setting's value as a display gave it, and the most it goes to. */
export interface VcpValue {
  current: number;
  max: number;
}

/**
 * A display's reply to Get VCP Feature for `code`, as the native part read
 * it: null unless it is whole, is for that code, says the code is
 * supported, has a sound checksum and a maximum above zero. A value above
 * the maximum is taken as the maximum, as some displays give one.
 */
export function readVcpReply(read: unknown, code: VcpCode): VcpValue | null {
  if (!Array.isArray(read) || read.length > 64) return null;
  const bytes = read as unknown[];
  if (!bytes.every((one) => Number.isInteger(one) && 0 <= (one as number))) {
    return null;
  }
  const all = bytes as number[];
  if (all.some((one) => one > 0xff)) return null;
  for (let at = 0; at + VCP_REPLY_LENGTH <= all.length; at++) {
    const reply = all.slice(at, at + VCP_REPLY_LENGTH);
    if (reply[0] !== DISPLAY_WRITE || reply[1] !== 0x88) continue;
    if (reply[2] !== GET_VCP_REPLY) continue;
    const sum = xor(REPLY_HOST, reply.slice(0, VCP_REPLY_LENGTH - 1));
    if (sum !== reply[VCP_REPLY_LENGTH - 1]) return null;
    // A result other than nought says the display doesn't have it.
    if (reply[3] !== 0 || reply[4] !== code) return null;
    const max = (reply[6]! << 8) | reply[7]!;
    const current = (reply[8]! << 8) | reply[9]!;
    if (max === 0) return null;
    return { current: Math.min(current, max), max };
  }
  return null;
}

/** A value as a share of its maximum, as a whole percent. */
export const toPercent = ({ current, max }: VcpValue): number =>
  Math.round((current * 100) / max);

/** A whole percent as the display counts, for one going to `max`. */
export const fromPercent = (percent: number, max: number): number =>
  Math.round((Math.min(100, Math.max(0, percent)) * max) / 100);

export const isPercent = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 100;

/** How many steps the brightness keys take from dark to full, as they do
 *  on a Mac's own display. */
export const BRIGHTNESS_STEPS = 16;

/** The sixteen steps, as whole percents, from dark to full. */
const STEPS = Array.from({ length: BRIGHTNESS_STEPS + 1 }, (_, step) =>
  Math.round((step * 100) / BRIGHTNESS_STEPS),
);

/**
 * Where one press of a brightness key takes a display at `percent`: to the
 * next of the sixteen steps up or down, so a display set between two goes
 * to the nearer in that direction, and never past either end.
 */
export function stepPercent(percent: number, direction: 1 | -1): number {
  return direction > 0
    ? (STEPS.find((step) => step > percent) ?? 100)
    : (STEPS.findLast((step) => step < percent) ?? 0);
}

/**
 * A display's value after one press of a brightness key, as it counts. A
 * display with few levels of its own would round a step back to where it
 * was, so it moves one of its own levels instead.
 */
export function stepValue(value: VcpValue, direction: 1 | -1): number {
  const next = fromPercent(stepPercent(toPercent(value), direction), value.max);
  if (next !== value.current) return next;
  return Math.min(value.max, Math.max(0, value.current + direction));
}

/** An external display, as the native part lists it. */
export interface ExternalDisplay {
  /** macOS's own UUID for the display, in capitals. */
  id: string;
  /** Its name, as System Settings shows it. */
  name: string;
  /** Where it is, in points, counted from the main display's top left
   *  corner, as the pointer is. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Whether its cable reaches it in a way DDC/CI can go down: not one
   *  over AirPlay, say. Whether it answers is another matter. */
  ddc: boolean;
}

/** More displays than a Mac drives. */
const MAX_DISPLAYS = 16;
const MAX_NAME = 64;
const FAR = 1_000_000;
const UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

/** Whether this is a display's id as the native part gives it: a UUID in
 *  capitals. */
export const isDisplayId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

const isPlace = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < FAR;

/** A display's name, made fit to show: one line, not too long, and never
 *  empty. */
function nameOf(value: unknown): string {
  const text =
    typeof value === 'string'
      ? value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim()
      : '';
  return text ? [...text].slice(0, MAX_NAME).join('') : 'Display';
}

/**
 * The external displays the native part listed, as they can be trusted:
 * each with a UUID, a place and a size, once. One that is unsound is left
 * out, not the rest with it: a display is only ever set by its id.
 */
export function readExternalDisplays(listed: unknown): ExternalDisplay[] {
  if (!Array.isArray(listed)) return [];
  const seen = new Set<string>();
  const displays: ExternalDisplay[] = [];
  for (const one of (listed as unknown[]).slice(0, MAX_DISPLAYS)) {
    if (!one || typeof one !== 'object') continue;
    const { id, name, x, y, width, height, ddc } = one as Record<
      string,
      unknown
    >;
    if (typeof id !== 'string') continue;
    const upper = id.toUpperCase();
    if (!UUID.test(upper) || seen.has(upper)) continue;
    if (!isPlace(x) || !isPlace(y) || !isPlace(width) || !isPlace(height)) {
      continue;
    }
    if (width <= 0 || height <= 0) continue;
    seen.add(upper);
    displays.push({
      id: upper,
      name: nameOf(name),
      x,
      y,
      width,
      height,
      ddc: ddc === true,
    });
  }
  return displays;
}

/** The display a point is on, of those given; null if it is on none of
 *  them, as on the Mac's own display. */
export function displayAt<T extends Omit<ExternalDisplay, 'id' | 'name'>>(
  point: { x: number; y: number },
  displays: readonly T[],
): T | null {
  return (
    displays.find(
      (one) =>
        point.x >= one.x &&
        point.x < one.x + one.width &&
        point.y >= one.y &&
        point.y < one.y + one.height,
    ) ?? null
  );
}

/** Where the pointer is, as the native part read it; null if it is
 *  anything else. */
export function readPoint(value: unknown): { x: number; y: number } | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y } = value as Record<string, unknown>;
  return typeof x === 'number' &&
    typeof y === 'number' &&
    Number.isFinite(x) &&
    Number.isFinite(y)
    ? { x, y }
    : null;
}

/** One display's line in the menu bar's menu, with a slider for each
 *  setting it answers for. */
export interface BrightnessLine {
  id: string;
  name: string;
  /** Whether it answered: one that doesn't is listed as not supported,
   *  with no slider. */
  supported: boolean;
  /** Its brightness, as a percent; null where it isn't supported. */
  brightness: number | null;
  /** Its contrast, as a percent; null where it doesn't offer one. */
  contrast: number | null;
}

/** What a face shows for a display that doesn't answer. */
export const NOT_SUPPORTED = 'Not Supported';

/** How it stands, for its row in Settings. */
export interface BrightnessStatus {
  /** Why it can't work on this Mac, in a plain sentence. */
  problem?: string;
}

/** The sentence shown, and the error given, where this Mac can't talk to
 *  displays: its native part lacks the calls, as an Intel Mac or a macOS
 *  update may. */
export const CANT_REACH_DISPLAYS =
  'External displays can’t be dimmed from this Mac';

/** The note given, and the error, while it is turned off. */
export const BRIGHTNESS_OFF =
  'Turn on External Display Brightness in Settings › Launcher';

/** How it stands: only once it is turned on is anything said. */
export function brightnessStatus(
  on: boolean,
  canReach: boolean,
): BrightnessStatus {
  return on && !canReach ? { problem: CANT_REACH_DISPLAYS } : {};
}

/** The note shown as a brightness key or command sets a display. */
export const brightnessNote = (name: string, percent: number): string =>
  `${name}: ${percent}%`;
