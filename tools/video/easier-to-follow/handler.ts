// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  appLetters,
  defineHandler,
  eventsBeside,
  FOLLOW_WORDS,
  fileInput,
  followWork,
  h264Args,
  nothingToShow,
  probeMedia,
  runFfmpeg,
  sourceVideoBitrate,
  zoomsOf,
} from '../../backend';
import { parseList } from '../../options';
import { options } from './options';

/**
 * Makes a copy of a screen recording made in Offlane that is easier to
 * follow, from what was noted as it was recorded: a ring at each click, the
 * shortcuts pressed shown at the bottom, a larger pointer that moves
 * steadily, and the picture zoomed in on clicks, less the zooms turned off
 * on its page. The recording itself is never changed. Re-encoded as H.264
 * and AAC in MP4, a little above the source's bitrate, as the zooms make
 * more of the picture change.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    const events = await eventsBeside(input);
    if (!events) throw new Error(FOLLOW_WORDS.notNoted);
    const choices = {
      clicks: values.clicks,
      shortcuts: values.shortcuts,
      pointer: values.pointer,
      zoom: values.zoom,
      zoomsOff: parseList(values.zoomsOff) ?? [],
    };
    const zooms = zoomsOf(events);
    if (nothingToShow(events, choices, zooms)) {
      throw new Error(FOLLOW_WORDS.nothing);
    }
    if (choices.shortcuts && events.keys !== 'on') {
      context.note(
        events.keys === 'refused'
          ? FOLLOW_WORDS.keysRefused
          : FOLLOW_WORDS.keysOff,
      );
    }
    const media = await probeMedia(context, input);
    const video = media.video;
    if (!video) throw new Error(FOLLOW_WORDS.notNoted);
    // The places noted are in the recording's own pixels.
    if (video.width !== events.width || video.height !== events.height) {
      throw new Error(FOLLOW_WORDS.notNoted);
    }
    const folder = await mkdtemp(path.join(os.tmpdir(), 'offlane-follow-'));
    try {
      const work = await followWork(folder, events, choices, zooms, () =>
        appLetters(),
      );
      const output = context.outputPath('-follow', 'mp4');
      await runFfmpeg(
        context,
        [
          '-i',
          fileInput(input),
          ...work.inputs,
          '-filter_complex',
          work.graph,
          '-map',
          '[follow]',
          '-map',
          '0:a?',
          ...(await h264Args(context, sourceVideoBitrate(media) * 1.25)),
          output,
        ],
        media.duration,
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  },
});
