// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, editorList, toggle } from '../../options';

export const options = defineOptions({
  clicks: toggle('Show Clicks', true),
  shortcuts: toggle('Show Shortcuts', true),
  pointer: toggle('Larger, Steadier Pointer', false),
  zoom: toggle('Zoom In on Clicks', true),
  // The zooms turned off on its page, by their numbers from 1, as the
  // core lists them for the recording.
  zoomsOff: editorList('Zooms Turned Off'),
});
