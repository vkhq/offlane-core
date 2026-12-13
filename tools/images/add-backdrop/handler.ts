// SPDX-License-Identifier: GPL-3.0-or-later
import { defineHandler, runImage } from '../../backend';
import { BACKDROP_SUFFIX, backdropOfValues } from '../../options';
import { options } from './options';

/**
 * Puts each picture on the backdrop chosen: room round it, its corners
 * rounded and a shadow under it, the whole made the shape chosen. What is
 * transparent in a picture shows the backdrop. Saved as a copy in the
 * format it came in, with none of the picture's metadata, as Mark Up
 * Image saves; the file given is never changed.
 */
export default defineHandler({
  options,
  async run(context) {
    await runImage(context, {
      op: { kind: 'backdrop', backdrop: backdropOfValues(context.values) },
      suffix: BACKDROP_SUFFIX,
    });
  },
});
