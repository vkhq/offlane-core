// SPDX-License-Identifier: GPL-3.0-or-later
// Why a tool the launcher offers can't run on this Mac now, as its rows
// say it: dimmed, with a few words beside them and the whole reason when
// ↵ is pressed or VoiceOver reads them. Worked out by main from what this
// Mac can do, what is downloaded and the values a run would use; the page
// gets only the words. No Electron, Node or React imports, so main and the
// unit tests load it.
import { type EngineOffer, resolveEngine, shortReason } from '../engines';
import {
  type MacState,
  type Reason,
  speechLanguageReason,
} from '../helper/reasons';
import { offersForFiles } from '../media/engines';
import { engineOption, isShown, type Options } from '../tools';
import type { Values } from './launch';

/** Why a tool can't run here: in full, and in the few words its row has
 *  room for beside its title. */
export type CantRun = { words: string; short: string };

/** What a tool's rows are dimmed by, worked out from. */
export interface CantRunInput {
  options: Options;
  /** The engines its Engine option offers here; none without one. */
  offers: readonly EngineOffer[];
  /** Why macOS can't run a tool that has no Engine option, if it can't. */
  macReason: Reason | null;
  /** The values a run from the launcher would use, as main worked them
   *  out; null when only the tool's page can say. */
  values: Values | null;
  mac: MacState;
  /** What hears speech for a tool whose Engine option is for other work
   *  (Burn In Subtitles); without it, the tool's own engine. */
  speech?: Pick<EngineOffer, 'kind'> | null;
}

/** The few words for a reason, beside a row. */
function shortOf(reason: Reason | null): string {
  switch (reason?.code) {
    case 'language-missing':
      return 'Language to download';
    case 'language-unsupported':
      return 'Language not on this Mac';
    case 'translation-language-missing':
      return 'Language to add';
    case 'macos-too-old':
      return 'Needs a newer macOS';
    default:
      // The words are the same for every area but macOS's version.
      return shortReason('media', reason);
  }
}

const said = (reason: Reason, short = shortOf(reason)): CantRun => ({
  words: reason.words,
  short,
});

/**
 * Why a tool can't run on this Mac now, or null if it can. A tool with an
 * Engine option runs on the engine its remembered choice resolves to, as
 * a run would (resolveEngine): that engine's reason, or that it isn't
 * downloaded. Speech in a language that is still to come from Apple can't
 * be transcribed until it has. A tool without an Engine option goes by
 * macOS's reason alone.
 */
export function cantRun({
  options,
  offers,
  macReason,
  values,
  mac,
  speech,
}: CantRunInput): CantRun | null {
  const found = engineOption(options);
  if (!found) return macReason ? said(macReason) : null;
  const [key, setting] = found;
  const chosen = values?.[key];
  const offer = resolveEngine(offers, typeof chosen === 'string' ? chosen : '');
  if (!offer) {
    return {
      words: 'No engine can do this on this Mac.',
      short: 'Can’t run on this Mac',
    };
  }
  if (!offer.ready) {
    if (offer.kind === 'macos' && offer.reason) {
      return said(offer.reason, shortReason(setting.area, offer.reason));
    }
    return {
      words: `${offer.name} isn’t downloaded yet.`,
      short: 'Not downloaded',
    };
  }
  // Only macOS's own speech needs each language downloaded: a downloaded
  // engine has every language it lists.
  const hearing =
    offer.area === 'speech' || speech === undefined ? offer : speech;
  if (hearing?.kind !== 'macos' || mac.status !== 'known' || !values) {
    return null;
  }
  for (const [name, one] of Object.entries(options)) {
    if (
      one.kind !== 'macChoice' ||
      one.source !== 'speech-languages' ||
      !isShown(options, name, values)
    ) {
      continue;
    }
    const language = values[name];
    if (typeof language !== 'string' || language === '') continue;
    const reason = speechLanguageReason(language, mac.capabilities.speech);
    if (reason) return said(reason);
  }
  return null;
}

/**
 * The engine a run from the launcher would use, as the queue resolves it:
 * the remembered choice in `values`, as it stands for the files held
 * (macOS's can't be used for one it can't read), else the first. Null for
 * a tool with no Engine option, or none to resolve to.
 */
export function launchEngine({
  toolId,
  options,
  offers,
  values,
  names,
}: {
  toolId: string;
  options: Options;
  offers: readonly EngineOffer[];
  values: Values | null;
  /** The names of the files held. */
  names: readonly string[];
}): EngineOffer | null {
  const found = engineOption(options);
  if (!found) return null;
  const chosen = values?.[found[0]];
  return resolveEngine(
    offersForFiles(toolId, offers, { inputs: names, attachments: {} }),
    typeof chosen === 'string' ? chosen : '',
  );
}
