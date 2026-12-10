// What a setting typed while files are held is taken to mean: "1.5x" is a
// speed, "720p" a size, "0:10-0:25" a part to keep. A fixed table and small
// parsers, no guessing: what doesn't read as a setting is only a filter.
// Every value is one the tool's own options offer, so it passes the same
// checks as a page's. No Electron, Node or React imports, so main and the
// unit tests load it.
import type { FileKind } from '../fileKinds';
import { clock, type Options, parseClock } from '../tools';
import { durationText, type HeldFacts } from './held';
import type { Launch, Values } from './launch';
import type { LauncherItem } from './types';

/** A setting read from what was typed, for one tool. */
export interface TypedSetting {
  toolId: string;
  values: Values;
  /** What was understood, as its row says it: "Trim 0:10 – 0:25 (15 s)". */
  title: string;
  /** One of the tool's choices says the same: that row gives way to this. */
  choice?: string;
  /** It needs the file's length, not known yet. */
  needsLength?: true;
}

/** What was read: the settings, and why there is none, if that is worth
 *  saying ("The video is only 0:42 long"). */
export interface Typed {
  settings: TypedSetting[];
  note?: string;
}

export interface ReadContext {
  /** The kind the files held all are. */
  kind: FileKind;
  /** What is known of the file, when one is held. */
  facts?: HeldFacts;
  /** How many files are held: first and last seconds are for one. */
  count?: number;
  /** A tool's options, as its back end checks them. */
  optionsOf: (toolId: string) => Options | undefined;
  launchOf: (toolId: string) => Launch | undefined;
}

/** The longest text read as a setting. */
const MAX_TEXT = 40;

/** A select option's choices, or none. */
function listOf(options: Options | undefined, key: string): string[] {
  const setting = options?.[key];
  return setting?.kind === 'select' ? [...setting.options] : [];
}

/** The id of the tool's choice whose values are exactly these, if any. */
function choiceFor(
  launch: Launch | undefined,
  values: Values,
): string | undefined {
  return launch?.choices?.find(
    (choice) =>
      Object.keys(choice.values).length === Object.keys(values).length &&
      Object.entries(choice.values).every(
        ([key, value]) => values[key] === value,
      ),
  )?.id;
}

/** A number as it is said: "1.5", never "1.50". */
const said = (value: number) => String(Math.round(value * 100) / 100);

/** A setting, with the choice that says the same, if there is one. */
function setting(
  context: ReadContext,
  toolId: string,
  values: Values,
  title: string,
): TypedSetting[] {
  if (!context.optionsOf(toolId)) return [];
  const choice = choiceFor(context.launchOf(toolId), values);
  return [{ toolId, values, title, ...(choice && { choice }) }];
}

/** Of a list of options, the nearest to `wanted` by `valueOf`, with how
 *  far off it is. */
function nearest(
  list: readonly string[],
  wanted: number,
  valueOf: (option: string) => number,
  distance: (a: number, b: number) => number = (a, b) => Math.abs(a - b),
): { option: string; exact: boolean } | null {
  let best: { option: string; off: number } | null = null;
  for (const option of list) {
    const value = valueOf(option);
    if (!Number.isFinite(value)) continue;
    const off = distance(value, wanted);
    if (!best || off < best.off) best = { option, off };
  }
  return best && { option: best.option, exact: best.off < 1e-9 };
}

// Audio formats, as each tool lists them, by what may be typed.
const AUDIO_FORMATS: Record<string, string> = {
  mp3: 'MP3',
  m4a: 'M4A',
  aac: 'M4A',
  wav: 'WAV',
  wave: 'WAV',
  flac: 'FLAC',
  ogg: 'OGG',
  oga: 'OGG',
  opus: 'Opus',
  aif: 'AIFF',
  aiff: 'AIFF',
  alac: 'ALAC',
};

const IMAGE_FORMATS: Record<string, string> = {
  jpg: 'JPEG',
  jpeg: 'JPEG',
  png: 'PNG',
  webp: 'WebP',
  heic: 'HEIC',
  heif: 'HEIC',
  avif: 'AVIF',
  tif: 'TIFF',
  tiff: 'TIFF',
};

/** "mp3", "to wav", "as flac", "in m4a": a format, by its name. */
function formatOf(text: string): string | null {
  return (
    /^(?:(?:to|as|in|into)\s+)?\.?([a-z0-9]{2,5})$/.exec(text)?.[1] ?? null
  );
}

function audioFormats(text: string, context: ReadContext): TypedSetting[] {
  const typed = formatOf(text);
  const format = typed && AUDIO_FORMATS[typed];
  if (!format) return [];
  if (context.kind === 'audio') {
    if (
      !listOf(context.optionsOf('convert-audio'), 'format').includes(format)
    ) {
      return [];
    }
    return setting(
      context,
      'convert-audio',
      { format },
      `Convert to ${format}`,
    );
  }
  if (context.kind === 'video') {
    if (
      !listOf(context.optionsOf('extract-audio'), 'format').includes(format)
    ) {
      return [];
    }
    return setting(
      context,
      'extract-audio',
      { format },
      `Extract Audio as ${format}`,
    );
  }
  return [];
}

function imageFormats(text: string, context: ReadContext): TypedSetting[] {
  const typed = formatOf(text);
  const format = typed && IMAGE_FORMATS[typed];
  if (!format || context.kind !== 'image') return [];
  if (!listOf(context.optionsOf('convert-images'), 'format').includes(format)) {
    return [];
  }
  return setting(context, 'convert-images', { format }, `Convert to ${format}`);
}

/** "gif", "to gif", "make a gif": Video to GIF, which opens. */
function gif(text: string, context: ReadContext): TypedSetting[] {
  if (context.kind !== 'video') return [];
  if (!/^(?:(?:to|as|make|make a)\s+)?gif$/.test(text)) return [];
  return setting(context, 'video-to-gif', {}, 'Video to GIF');
}

/** "1.5x", "2×", "x2", "0.5 x": a speed, or the nearest one offered. */
function speed(text: string, context: ReadContext): TypedSetting[] {
  if (context.kind !== 'video') return [];
  const match =
    /^(?:x\s*(\d+(?:\.\d+)?|\.\d+)|(\d+(?:\.\d+)?|\.\d+)\s*[x×])(?:\s*speed)?$/.exec(
      text,
    );
  if (!match) return [];
  const wanted = Number(match[1] ?? match[2]);
  if (!(wanted >= 0.1 && wanted <= 16)) return [];
  const speeds = listOf(context.optionsOf('change-speed'), 'speed');
  const found = nearest(speeds, wanted, Number.parseFloat, (a, b) =>
    Math.abs(Math.log(a / b)),
  );
  // 1× changes nothing.
  if (!found || Number.parseFloat(found.option) === 1) return [];
  const verb = Number.parseFloat(found.option) > 1 ? 'Speed Up' : 'Slow Down';
  return setting(
    context,
    'change-speed',
    { speed: found.option },
    found.exact
      ? `${verb} to ${found.option}`
      : `${verb} to ${found.option}, the nearest to ${said(wanted)}×`,
  );
}

/** A size's two sides: "1280 × 720" → [1280, 720]. */
const sidesOf = (size: string) => size.split(' × ').map(Number);

/** Named sizes, by the height of a landscape picture. */
const NAMED_HEIGHTS: Record<string, number> = {
  '4k': 2160,
  uhd: 2160,
  '2k': 1440,
  qhd: 1440,
  fhd: 1080,
  'full hd': 1080,
  hd: 720,
  sd: 480,
};

/** "720", "720p", "1280x720", "4k": a size to fit the video inside. */
function resize(text: string, context: ReadContext): TypedSetting[] {
  if (context.kind !== 'video') return [];
  const options = context.optionsOf('resize-video');
  const presets = listOf(options, 'size').filter((size) => size !== 'Custom');
  const preset = (size: string) =>
    setting(context, 'resize-video', { size }, `Resize to ${size}`);
  const named = NAMED_HEIGHTS[text];
  const height = named ?? Number(/^(\d{3,4})p$/.exec(text)?.[1] ?? Number.NaN);
  if (Number.isFinite(height)) {
    const size = presets.find((one) => Math.min(...sidesOf(one)) === height);
    return size ? preset(size) : [];
  }
  const plain = /^(\d{3,4})$/.exec(text)?.[1];
  if (plain) {
    const side = Number(plain);
    const size = presets.find((one) => sidesOf(one).includes(side));
    return size ? preset(size) : [];
  }
  const pair = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/.exec(text);
  if (!pair) return [];
  const [width, high] = [Number(pair[1]), Number(pair[2])];
  if (width < 16 || high < 16 || width > 7680 || high > 7680) return [];
  // A preset either way round: the video is fitted inside it.
  const size = presets.find((one) => {
    const [a, b] = sidesOf(one);
    return (a === width && b === high) || (a === high && b === width);
  });
  if (size) return preset(size);
  if (options?.width?.kind !== 'number' || options.height?.kind !== 'number') {
    return [];
  }
  return setting(
    context,
    'resize-video',
    { size: 'Custom', width, height: high },
    `Resize to ${width} × ${high}`,
  );
}

/** Shapes by name and by ratio, as the aspect presets begin. */
const SHAPES: Record<string, string> = {
  square: '1:1',
  vertical: '9:16',
  reels: '9:16',
  reel: '9:16',
  story: '9:16',
  stories: '9:16',
  shorts: '9:16',
  tiktok: '9:16',
  landscape: '16:9',
  widescreen: '16:9',
  portrait: '4:5',
  classic: '4:3',
  cinema: '21:9',
};

/** "9:16", "square", "reels": a shape, with bars. */
function aspect(text: string, context: ReadContext): TypedSetting[] {
  if (context.kind !== 'video') return [];
  const ratio = SHAPES[text] ?? /^(\d{1,2}:\d{1,2})$/.exec(text)?.[1];
  if (!ratio) return [];
  const preset = listOf(
    context.optionsOf('change-aspect-ratio'),
    'aspect',
  ).find((one) => one.split(' ')[0] === ratio);
  if (!preset) return [];
  return setting(
    context,
    'change-aspect-ratio',
    { aspect: preset, fit: 'Fit with Bars' },
    `Change to ${ratio} with Bars`,
  );
}

/** Turns, by what may be typed. */
const TURNS: Record<string, string> = {
  '90': '90° Right',
  right: '90° Right',
  cw: '90° Right',
  clockwise: '90° Right',
  '-90': '90° Left',
  '270': '90° Left',
  left: '90° Left',
  ccw: '90° Left',
  anticlockwise: '90° Left',
  counterclockwise: '90° Left',
  '180': '180°',
  'upside down': '180°',
};

/** "90", "left", "rotate right", "180", "flip": a turn, or a mirror. */
function rotate(text: string, context: ReadContext): TypedSetting[] {
  const toolId =
    context.kind === 'video'
      ? 'rotate-video'
      : context.kind === 'image'
        ? 'rotate-images'
        : null;
  if (!toolId) return [];
  const words = text.replace(/^(?:rotate|turn)\s+/, '').replace(/°$/, '');
  const turns = listOf(context.optionsOf(toolId), 'rotate');
  // A mirror alone: only where there is no turning by default.
  if (/^(?:flip|mirror)$/.test(words)) {
    if (!turns.includes('None')) return [];
    return setting(
      context,
      toolId,
      { rotate: 'None', flipHorizontally: true },
      'Flip Horizontally',
    );
  }
  const turn = TURNS[words];
  if (!turn || !turns.includes(turn)) return [];
  return setting(context, toolId, { rotate: turn }, `Rotate ${turn}`);
}

/** "q60", "quality 60", "60%": how much to compress. */
function quality(text: string, context: ReadContext): TypedSetting[] {
  const toolId =
    context.kind === 'video'
      ? 'compress-video'
      : context.kind === 'image'
        ? 'compress-images'
        : null;
  if (!toolId) return [];
  const match = /^(?:(?:q|quality)\s*(\d{1,3})|(\d{1,3})\s*%)$/.exec(text);
  if (!match) return [];
  const value = Number(match[1] ?? match[2]);
  if (!(value >= 1 && value <= 100)) return [];
  if (context.optionsOf(toolId)?.quality?.kind !== 'slider') return [];
  return setting(
    context,
    toolId,
    { quality: value },
    `Compress at Quality ${value}`,
  );
}

/** "1920", "1280px": a picture's width, or the nearest one offered. */
function imageWidth(text: string, context: ReadContext): TypedSetting[] {
  if (context.kind !== 'image') return [];
  const match = /^(\d{2,5})\s*(?:px)?$/.exec(text);
  if (!match) return [];
  const wanted = Number(match[1]);
  if (wanted < 16 || wanted > 20_000) return [];
  const widths = listOf(context.optionsOf('resize-images'), 'width');
  const found = nearest(widths, wanted, Number.parseFloat);
  if (!found) return [];
  return setting(
    context,
    'resize-images',
    { width: found.option },
    found.exact
      ? `Resize to ${found.option}`
      : `Resize to ${found.option}, the nearest to ${wanted} px`,
  );
}

/** A moment as it is said: "0:10", "1:05.50". */
const momentText = (seconds: number) =>
  Number.isInteger(seconds) ? durationText(seconds) : clock(seconds);

/** A length as it is said: "15 s", "1:30". */
const lengthText = (seconds: number) =>
  seconds < 60 ? `${said(seconds)} s` : durationText(seconds);

/** The trim tool for a kind of file. */
const trimTool = (kind: FileKind) =>
  kind === 'video' ? 'trim-video' : kind === 'audio' ? 'trim-audio' : null;

/** What is said when a time is past the end of the file. */
const tooLong = (kind: FileKind, duration: number) =>
  `The ${kind === 'video' ? 'video' : 'sound'} is only ${durationText(duration)} long`;

/** "0:10-0:25", "10s-25s", "10 to 25": a part to keep. */
function trim(text: string, context: ReadContext): Typed {
  const toolId = trimTool(context.kind);
  if (!toolId) return { settings: [] };
  const match = /^(\S+?)\s*(?:-|–|—|\bto\b)\s*(\S+)$/.exec(text);
  if (!match) return { settings: [] };
  const start = parseClock(match[1]);
  const end = parseClock(match[2]);
  if (start === null || end === null || !(end > start)) return { settings: [] };
  const duration = context.facts?.duration;
  if (duration !== undefined && end > duration + 0.05) {
    return { settings: [], note: tooLong(context.kind, duration) };
  }
  return {
    settings: setting(
      context,
      toolId,
      { start, end },
      `Trim ${momentText(start)} – ${momentText(end)} (${lengthText(end - start)})`,
    ),
  };
}

/** "30", "30s", "90 seconds", "1:30", "2 min": a length, in seconds. */
function secondsOf(text: string): number | null {
  const minutes = /^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minutes?)$/.exec(text);
  if (minutes) return Number(minutes[1]) * 60;
  const seconds = /^(\d+(?:\.\d+)?)\s*(?:s|secs?|seconds?)$/.exec(text);
  if (seconds) return Number(seconds[1]);
  return parseClock(text);
}

/**
 * "first 30s", "last 10s": the start or the end of one file, which needs
 * its length. Until that is known the setting says so (`needsLength`),
 * and its values are worked out again once it is; longer than the file,
 * it is said, and there is none.
 */
function firstLast(text: string, context: ReadContext): Typed {
  const toolId = trimTool(context.kind);
  const match = /^(first|last)\s+(.+)$/.exec(text);
  if (!toolId || !match || (context.count ?? 1) !== 1) {
    return { settings: [] };
  }
  const seconds = secondsOf(match[2]);
  if (seconds === null || !(seconds > 0)) return { settings: [] };
  const which = match[1] as 'first' | 'last';
  const title = `Trim to the ${which} ${lengthText(seconds)}`;
  const duration = context.facts?.duration;
  if (duration === undefined) {
    if (!context.optionsOf(toolId)) return { settings: [] };
    return {
      settings: [{ toolId, values: {}, title, needsLength: true }],
    };
  }
  if (seconds > duration + 0.05) {
    return { settings: [], note: tooLong(context.kind, duration) };
  }
  const start =
    which === 'first' ? 0 : Math.round((duration - seconds) * 100) / 100;
  const end = which === 'first' ? seconds : Math.round(duration * 100) / 100;
  return {
    settings: setting(
      context,
      toolId,
      { start: Math.max(0, start), end },
      `${title} (${momentText(Math.max(0, start))} – ${momentText(end)})`,
    ),
  };
}

/** The parsers, in the order their settings are offered. */
const READERS: readonly ((
  text: string,
  context: ReadContext,
) => TypedSetting[])[] = [
  audioFormats,
  imageFormats,
  gif,
  speed,
  resize,
  aspect,
  rotate,
  quality,
  imageWidth,
];

/** The most settings offered for one text. */
export const MAX_TYPED = 3;

/**
 * What `text` says as settings for files of the kind held: none when it
 * reads as no setting, which is then only a filter. Of several kinds, or of
 * a kind no tool here takes, none.
 */
export function readSettings(text: string, context: ReadContext): Typed {
  const typed = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!typed || typed.length > MAX_TEXT) return { settings: [] };
  const trimmed = trim(typed, context);
  if (trimmed.note) return trimmed;
  const ends = firstLast(typed, context);
  if (ends.note) return ends;
  const settings = [
    ...trimmed.settings,
    ...ends.settings,
    ...READERS.flatMap((read) => read(typed, context)),
  ];
  return { settings: settings.slice(0, MAX_TYPED) };
}

/** The key of a typed setting's row: its tool's, which reading of the text
 *  it is for (so a row for older text never names one for newer), and
 *  which of that reading's settings. */
export const typedKey = (toolId: string, turn: number, at: number) =>
  `${toolId}:typed-${turn % 1_000_000_000}-${at}`;

/** The page asks what is typed says, while files are held
 *  (`launcher:typed`). */
export interface TypedRequest {
  /** Rises with each: an answer to an older one is dropped. */
  requestId: number;
  text: string;
}

/** Main's answer: rows for the settings it read, for one hold and one
 *  text, each naming the row of a choice it replaces, if any, or the row
 *  it gives way to while that is listed. */
export interface TypedAnswer {
  requestId: number;
  holdId: string | null;
  text: string;
  rows: { item: LauncherItem; replaces?: string; yields?: string }[];
  /** Why there is none: "The video is only 0:42 long". */
  note?: string;
}

/** A request from the page, which is untrusted: a whole-number id, and a
 *  string of sane length. */
export function checkTypedRequest(request: unknown): TypedRequest {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Not a request');
  }
  const { requestId, text } = request as Record<string, unknown>;
  if (
    !Number.isSafeInteger(requestId) ||
    typeof text !== 'string' ||
    text.length > 1000
  ) {
    throw new Error('Not a request');
  }
  return { requestId: requestId as number, text };
}
