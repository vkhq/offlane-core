// App icons as macOS itself draws them: rounded, on its own background where
// an app brings none, whatever is in the app's icon file. Asked of macOS
// through a small script, many at a time, as starting one takes longer than
// drawing thirty. It asks no permission, and the script is a constant: paths
// are handed to it apart. No Electron import, so unit tests can load it.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

/** The most drawn by one script: a screenful of rows, with room. */
const BATCH = 30;

/** How long more may join the ones asked for. */
const GATHER_MS = 10;

const SCRIPT = `function run(argv) {
  ObjC.import('AppKit');
  const size = Number(argv[0]);
  for (let i = 1; i + 1 < argv.length; i += 2) {
    if (!$.NSFileManager.defaultManager.fileExistsAtPath(argv[i])) continue;
    const icon = $.NSWorkspace.sharedWorkspace.iconForFile(argv[i]);
    const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(null, size, size, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0);
    $.NSGraphicsContext.saveGraphicsState;
    $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
    $.NSGraphicsContext.currentContext.imageInterpolation = $.NSImageInterpolationHigh;
    icon.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, size, size), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1);
    $.NSGraphicsContext.restoreGraphicsState;
    rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).writeToFileAtomically(argv[i + 1], true);
  }
}`;

/** Draws icons to files, for pairs of app and file; those it can't are left
 *  out. */
export type DrawIcons = (
  pairs: readonly { app: string; file: string }[],
) => Promise<void>;

/** Draws them with the script, as PNGs this many pixels wide. */
export const drawWithScript =
  (pixels: number): DrawIcons =>
  (pairs) =>
    new Promise((resolve, reject) =>
      execFile(
        '/usr/bin/osascript',
        [
          '-l',
          'JavaScript',
          '-e',
          SCRIPT,
          String(pixels),
          ...pairs.flatMap(({ app, file }) => [app, file]),
        ],
        { timeout: 20_000 },
        (error) => (error ? reject(error) : resolve()),
      ),
    );

interface Wanted {
  app: string;
  resolve: (png: Buffer) => void;
  reject: (error: unknown) => void;
}

/** Icons as macOS draws them, gathered into few scripts. */
export class SystemIcons {
  private wanted: Wanted[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    /** Where they are drawn, to be read and deleted. */
    private readonly dir: string,
    private readonly draw: DrawIcons,
  ) {}

  /** An app's icon as PNG bytes; rejects if macOS gave none. */
  get(app: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.wanted.push({ app, resolve, reject });
      this.timer ??= setTimeout(() => {
        this.timer = null;
        const all = this.wanted.splice(0);
        for (let start = 0; start < all.length; start += BATCH) {
          void this.run(all.slice(start, start + BATCH));
        }
      }, GATHER_MS);
    });
  }

  private async run(batch: readonly Wanted[]): Promise<void> {
    const jobs = batch.map((wanted) => ({
      wanted,
      file: path.join(this.dir, `.drawn-${randomUUID()}.png`),
    }));
    let failure: unknown = new Error('macOS drew no icon');
    try {
      await mkdir(this.dir, { recursive: true });
      await this.draw(
        await Promise.all(
          jobs.map(async ({ wanted, file }) => ({
            // A link to an app (Safari's, in Applications) would be drawn
            // with a link's arrow.
            app: await realpath(wanted.app).catch(() => wanted.app),
            file,
          })),
        ),
      );
    } catch (error) {
      // Those it drew before it failed are still good.
      failure = error;
    }
    await Promise.all(
      jobs.map(async ({ wanted, file }) => {
        const png = await readFile(file).catch(() => null);
        await rm(file, { force: true }).catch(() => {});
        if (png && png.length > 0) wanted.resolve(png);
        else wanted.reject(failure);
      }),
    );
  }
}
