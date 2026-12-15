// The option builders a tool's options.ts uses. Shared by its page and its
// handler, so nothing here may import React or Electron.
export {
  colour,
  defineOptions,
  editorList,
  editorValue,
  engine,
  formatList,
  parseList,
  file,
  info,
  inList,
  language,
  languages,
  macChoice,
  notYet,
  number,
  onlyFor,
  pageRange,
  password,
  plan,
  quality,
  rawOnly,
  select,
  shownWhen,
  text,
  time,
  timeRange,
  toggle,
  widthPx,
  type OptionValues,
  type Options,
} from '../shared/tools';

// Fit Under, which the compress tools share (see targetSize.ts).
export {
  alreadyUnder,
  cannotFit,
  cannotFitPicture,
  fitDetail,
  fitOptions,
  fitTarget,
  fitVideo,
  fitWords,
  missedFit,
  nextPictureTry,
  retryRate,
  VIDEO_TRIES,
  type PictureTried,
} from './targetSize';

// Language codes as names ("es" → "Spanish"), for tracks offered by language.
export { languageName, sameLanguage } from '../shared/languages';

// What a tool's own pure files (its options, its launch and the work its
// page shares with its handler) use of shared/. A tool reaches shared/ only
// through here or ../backend, so what it depends on is in one place; this
// file stays free of Node, Electron and React, as the pages load it.
export { CREATE_LABELS, LOCKING_LABELS } from '../shared/archive/formats';
export type {
  HelperErrorCode,
  LanguageStatus,
} from '../shared/helper/protocol';
export { languageLabel } from '../shared/helper/reasons';
export {
  BACKGROUNDS,
  CUTOUT_FORMATS,
  cutoutProblem,
  FIRST_COLOUR,
} from '../shared/images/cutout';
export type { CutoutValues } from '../shared/images/cutout';
export {
  SUFFIX as MARK_UP_SUFFIX,
  UNREADABLE as MARK_UP_UNREADABLE,
  readWork as readMarkUpWork,
} from '../shared/images/markup';
export {
  BACKDROP_SUFFIX,
  CORNERS_CHOICES as BACKDROP_CORNERS,
  FILL_CHOICES as BACKDROP_FILLS,
  OWN_COLOUR as BACKDROP_OWN_COLOUR,
  SHADOW_CHOICES as BACKDROP_SHADOWS,
  SHAPE_CHOICES as BACKDROP_SHAPES,
  SPACE_CHOICES as BACKDROP_SPACES,
  backdropOfValues,
} from '../shared/images/backdrop';
export {
  FILLER_LANGUAGES,
  FILLERS_ABOUT,
  PAUSE_LEFT,
  SHORTEST_PAUSE,
} from '../shared/media/silences';
export { CUT_SUBTITLES } from '../shared/media/cutWords';
export { FFMPEG_ONLY } from '../shared/media/engines';
export { RECORD_INPUTS } from '../shared/media/recordInputs';
export { volumes } from '../shared/media/replaceAudio';
export {
  SUBTITLE_ACCEPT,
  SUBTITLE_STYLES,
  TEXT_SIZES,
} from '../shared/media/subtitles';
export type { BoardPage } from '../shared/pdf/board';
export {
  ALREADY_SMALL,
  COMPRESS_PRESETS,
  DEFAULT_PRESET,
  MAX_TARGET,
  MIN_TARGET,
  savingOf,
  sizeWords,
} from '../shared/pdf/compress';
export type { PresetName } from '../shared/pdf/compress';
export { counted } from '../shared/pdf/desk';
export {
  isTextColour,
  MAX_JOB_PAGES,
  MAX_MARKS,
  MIN_CROP,
} from '../shared/pdf/jobs';
export type {
  Box,
  FieldValue,
  RedactMark,
  TextColour,
} from '../shared/pdf/jobs';
export { markedBy, textOf, withMarks } from '../shared/pdf/marking';
export type { Marked } from '../shared/pdf/marking';
export {
  cleanName,
  naturalCompare,
  partNames,
  partNumber,
  uniqueNames,
} from '../shared/pdf/names';
export {
  MAX_THINGS,
  MIN_SIDE as MIN_PLACED_SIDE,
  TEXT_SIZES as PLACED_TEXT_SIZES,
} from '../shared/pdf/place';
export type { Carried, Size, Thing } from '../shared/pdf/place';
export {
  MAX_PLAN_PAGES,
  MAX_PLAN_PARTS,
  MAX_SIDE,
  MIN_SIDE,
  parsePlan,
  planOf,
} from '../shared/pdf/plan';
export type { PagePlan, PlanPage } from '../shared/pdf/plan';
export { MAX_RANGE_TEXT, parseRanges, rangeText } from '../shared/pdf/ranges';
export { overlaps, termsOf, wordsTaken } from '../shared/pdf/redact';
export type { MarkedWord } from '../shared/pdf/redact';
export { isSignatureId } from '../shared/pdf/signatures';
export type { SignatureInfo } from '../shared/pdf/signatures';
export { MAX_TARGETS } from '../shared/pdf/snap';
export type { SnapTarget } from '../shared/pdf/snap';
export {
  blankCuts,
  blankParts,
  cleanCuts,
  everyCuts,
  oddEvenParts,
  outlineParts,
  partsAtCuts,
} from '../shared/pdf/split';
export type { OutlineMark, SplitPart } from '../shared/pdf/split';
export {
  checkStamp,
  FIRST_NUMBERS,
  FIRST_WATERMARK,
  MAX_WATERMARK_TEXT,
  MOST_ANGLE,
  NUMBER_SIZES,
  NUMBER_STYLES,
  numberedCount,
  numberText,
  stampWork,
  WATERMARK_SIZES,
  watermarkedCount,
  watermarkText,
} from '../shared/pdf/stamp';
export type {
  NumberSize,
  NumberStyle,
  PageNumbers,
  Watermark,
  WatermarkSize,
} from '../shared/pdf/stamp';
export { around, fold, joinWords, searchFor, told } from '../shared/pdf/text';
export type { FormField, OutlineItem, Word } from '../shared/pdf/text';
export type { PdfId } from '../shared/pdf/types';
export { isBlank } from '../shared/pdf/typing';
export { partBytes, sizeCutsOf } from '../shared/pdf/weights';
export type { PageWeights } from '../shared/pdf/weights';
export type {
  FormatKind,
  RenameCase,
  RenameMode,
  RenameSettings,
  Where,
} from '../shared/rename/modes';
export type { RenameOrder } from '../shared/rename/order';
export {
  SAME_FORMAT as SAME_SHEET_FORMAT,
  SHEET_EXTENSIONS,
  SHEET_FORMAT_NAMES,
} from '../shared/sheets/formats';
export { TRANSCRIPT_FORMATS } from '../shared/text/subtitles';
export { MAX_PLAN_BYTES } from '../shared/tools';
export type { FormatSummary, ProbeResult } from '../shared/types';
