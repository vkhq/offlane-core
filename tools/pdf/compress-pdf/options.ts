import { defineOptions, password, select, text } from '../../options';
import { DEFAULT_TITLE, PRESET_TITLES } from './choices';

export const options = defineOptions({
  preset: select('Quality', [...PRESET_TITLES], DEFAULT_TITLE),
  // Empty aims at no size; otherwise presets are tried from the best
  // looking down until the file is under it.
  target: text('Target Size', '', 'None'),
  password: password('Password', 'If it has one'),
});
