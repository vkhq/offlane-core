// SPDX-License-Identifier: GPL-3.0-or-later
// What a tool's launch.ts imports: how it says what it does when the
// launcher holds files for it. Pure, like options.ts, so main, the pages
// and the tests all load it; it never reaches ../ui or ../backend.
export {
  already,
  choiceId,
  choicesFrom,
  defineLaunch,
  reencodes,
  type HeldFacts,
  type Launch,
  type LaunchChoice,
  type Values,
  needsPassword,
} from '../shared/launcher/launch';
export { displayName } from '../shared/launcher/held';
