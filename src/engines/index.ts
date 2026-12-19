// SPDX-License-Identifier: GPL-3.0-or-later
// Where a tool's handler goes to have work done: "recognize text with the
// engine chosen", never a program or a model's path. macOS's engine goes
// to the Mac helper; a downloaded one goes to its own runner, which runs
// its program (Whisper: engines/whisper.ts; BiRefNet: engines/subject.ts;
// Tesseract: engines/tesseract.ts; Mozilla's: engines/translation.ts).
// This is also the one place that says which engines a tool
// offers on this Mac, from what the Mac can do and what is downloaded, so
// the page, a run's check and the handler agree. No Electron import: tests
// drive it with fakes.

import {
  AREA_COMMANDS,
  type DownloadPart,
  type EngineArea,
  type EngineOffer,
  type EngineView,
  type ToolkitSource,
  engineDefinition,
  engineOffers,
  firstEngine,
  MACOS,
} from '../../shared/engines';
import type {
  HelperCommand,
  HelperRequests,
  HelperResults,
} from '../../shared/helper/protocol';
import type { MacState } from '../../shared/helper/reasons';
import type { ToolkitId } from '../../shared/toolkits';
import type { HelperRun, HelperRunOptions } from '../helper/run';

/** A tool with an Engine option, as main knows it. */
export type EngineTool = { id: string; name: string; area: EngineArea };

export type EnginesDeps = {
  /** The tools that have an Engine option. */
  tools: readonly EngineTool[];
  /** What is known of this Mac now. */
  mac: () => MacState;
  /** Runs a request on the Mac helper. */
  run: HelperRun;
  /** A part as published for this Mac; none until downloads are published. */
  part?: (id: string) => DownloadPart | null;
  /** The bytes an installed part keeps; none installed until then. */
  installed?: (id: string) => number | null;
  /** A toolkit an engine comes in (FFmpeg: the Media toolkit). */
  toolkit?: (id: ToolkitId) => ToolkitSource | null;
  /** What runs a downloaded engine's requests, as the helper runs
   *  macOS's; null for one that can't be run from here. */
  downloaded?: (engineId: string) => HelperRun | null;
  /** The languages a downloaded engine works in now, as what is
   *  downloaded for it says; null for one whose list never changes. */
  languages?: (engineId: string) => readonly string[] | null;
  /** This Mac's memory in bytes: an engine needing more isn't offered. */
  memory?: () => number;
};

/** A request for an engine: one of the helper's commands for its area,
 *  with what that command takes. */
export type EngineRequest<C extends HelperCommand> = {
  command: C;
  input: HelperRequests[C];
};

/** Why an engine couldn't take work: its words are the person's. */
export class EngineError extends Error {
  constructor(
    message: string,
    /** What the engine's program said of it, for debug info; never the
     *  person's words. */
    readonly detail = '',
  ) {
    super(message);
    this.name = 'EngineError';
  }
}

export class Engines {
  /** The engine and command of each request answered since these engines
   *  were made: an engine's first answer to a command is where it gets
   *  ready, which later ones don't wait for. */
  private readonly answered = new Set<string>();

  constructor(private readonly deps: EnginesDeps) {}

  /** The engines tool `toolId` offers now; none for a tool without an
   *  Engine option. */
  offersFor(toolId: string): EngineOffer[] {
    const tool = this.deps.tools.find((one) => one.id === toolId);
    return tool ? this.offers(tool.area, tool.name) : [];
  }

  /** The engines for `area`'s work, for the tool called `name`. */
  offers(area: EngineArea, name: string): EngineOffer[] {
    return engineOffers(area, name, {
      mac: this.deps.mac(),
      part: this.deps.part ?? (() => null),
      installed: this.deps.installed ?? (() => null),
      toolkit: this.deps.toolkit ?? (() => null),
      memory: this.deps.memory?.(),
      languages: this.deps.languages ?? (() => null),
    });
  }

  /** The engine `area`'s work runs on for the tool called `name` when it
   *  has no Engine option for that work (see firstEngine); null if there
   *  is none. */
  first(area: EngineArea, name: string): EngineOffer | null {
    return firstEngine(this.offers(area, name));
  }

  /** What every tool with an Engine option offers, for the page. */
  view(): EngineView {
    return Object.fromEntries(
      this.deps.tools.map((tool) => [tool.id, this.offersFor(tool.id)]),
    );
  }

  /**
   * Has `area`'s engine `choice` (the id a run's checked values hold) do
   * `request`. macOS's goes to the helper; a downloaded one to what runs
   * it. Anything else is refused, as is a command not of the area.
   */
  run<C extends HelperCommand>(
    area: EngineArea,
    choice: string,
    request: EngineRequest<C>,
    options?: HelperRunOptions,
  ): Promise<HelperResults[C]> {
    const engine = engineDefinition(area, choice);
    if (!engine) {
      return Promise.reject(new EngineError('That engine isn’t known.'));
    }
    if (!AREA_COMMANDS[area].includes(request.command)) {
      return Promise.reject(
        new EngineError(`${engine.name} can’t do that here.`),
      );
    }
    let run: HelperRun | null | undefined = this.deps.run;
    if (engine.id !== MACOS) {
      run = this.deps.downloaded?.(engine.id);
      if (!run) {
        return Promise.reject(
          new EngineError(`${engine.name} isn’t downloaded yet.`),
        );
      }
    }
    return run(request.command, request.input, options).then((result) => {
      this.answered.add(answeredKey(engine.id, request.command));
      return result;
    });
  }

  /**
   * Whether `area`'s engine `choice` has answered `command` since these
   * engines were made: false until its first answer, the one it may have
   * to get ready for, and for an engine that isn't known.
   */
  hasAnswered(area: EngineArea, choice: string, command: HelperCommand) {
    const engine = engineDefinition(area, choice);
    return (
      engine !== undefined && this.answered.has(answeredKey(engine.id, command))
    );
  }
}

/** How an engine's answered command is kept: neither holds a space. */
const answeredKey = (engineId: string, command: HelperCommand) =>
  `${engineId} ${command}`;

let current: Engines | null = null;

/** Sets the app's engines, once main has made them (tests: a fake). */
export function setEngines(next: Engines | null) {
  current = next;
}

/**
 * Has the engine a run chose do `request`: what handlers call, never the
 * helper or a program directly, so a tool needs no change for a second
 * engine. `choice` is the Engine option's value as the run's checked
 * values hold it, which main has already resolved and checked.
 */
export function runEngine<C extends HelperCommand>(
  area: EngineArea,
  choice: string,
  request: EngineRequest<C>,
  options?: HelperRunOptions,
): Promise<HelperResults[C]> {
  if (!current) {
    return Promise.reject(new EngineError('Engines aren’t ready yet.'));
  }
  return current.run(area, choice, request, options);
}

/**
 * Whether the engine a run chose has answered `command` before, since the
 * core started (see Engines.hasAnswered): a handler asks to say that a
 * first run's wait is only the first's. False while engines aren't ready.
 */
export function engineHasAnswered(
  area: EngineArea,
  choice: string,
  command: HelperCommand,
): boolean {
  return current ? current.hasAnswered(area, choice, command) : false;
}

/**
 * The engine `area`'s work runs on for the tool called `name`, where the
 * tool has no Engine option for it (Burn In Subtitles hears speech on the
 * speech engine that comes first: macOS's where it can, else one
 * downloaded); macOS's while engines aren't ready.
 */
export function firstEngineFor(
  area: EngineArea,
  name: string,
): EngineOffer | null {
  return current ? current.first(area, name) : null;
}

/**
 * Every engine `area`'s work could run on now for the tool called `name`,
 * as firstEngineFor chooses from, for a tool that needs a particular kind
 * (Cut Silences hears "um" and "uh" with Whisper only). None while engines
 * aren't ready.
 */
export function engineOffersFor(area: EngineArea, name: string): EngineOffer[] {
  return current ? current.offers(area, name) : [];
}
