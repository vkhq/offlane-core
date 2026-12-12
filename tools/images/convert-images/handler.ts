import {
  cameraPreview,
  convertFormats,
  defineHandler,
  imageKindOf,
  isRawName,
  jobRawReader,
  RAW_PROGRAM,
  runImage,
  withPreviewOffer,
} from '../../backend';
import { FROM_RAW, options } from './options';

/** Whether a run takes each RAW file's own preview. */
const fromPreview = (fromRaw: string) => fromRaw === FROM_RAW[1];

/**
 * Saves each picture in the chosen format, the right way up, with its
 * colour profile and details. What the format can't hold (transparency in
 * a JPEG, which gets white behind it; an animation's later frames) is said
 * in the job's note. HEIC is written by macOS itself.
 *
 * A camera RAW file is made into its full picture by macOS, or, if chosen,
 * gives the JPEG the camera saved in it, taken out by the camera RAW reader
 * that comes with the Media toolkit (see cameraPreview).
 */
export default defineHandler({
  options,
  // The reader is needed only for the preview, and only of a RAW file: a
  // run of other pictures, or of the full picture, never asks for it.
  programs: (values, inputs) =>
    fromPreview(values.fromRaw) && inputs.some(isRawName)
      ? [{ toolkit: 'media', name: RAW_PROGRAM }]
      : [],
  async run(context) {
    const { format, fromRaw } = context.values;
    if (!Object.hasOwn(convertFormats, format)) {
      throw new Error(`Offlane can’t make ${format || 'those'} images.`);
    }
    const to = convertFormats[format as keyof typeof convertFormats];
    const raw = (await imageKindOf(context.input)).rawExtension !== null;
    const reader = raw ? jobRawReader(context) : null;
    if (raw && fromPreview(fromRaw)) {
      if (!reader) {
        // A RAW file whose name didn't say so, so the run's check didn't
        // ask for the reader: asked for now, which offers the toolkit.
        context.program?.('media', RAW_PROGRAM);
        throw new Error('The camera RAW reader isn’t installed.');
      }
      await cameraPreview(context, to, { reader });
      return;
    }
    try {
      await runImage(context, {
        op: { kind: 'convert', format: to },
        suffix: '',
      });
    } catch (error) {
      throw await withPreviewOffer(context, error, reader);
    }
  },
});
