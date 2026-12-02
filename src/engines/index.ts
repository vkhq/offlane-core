// SPDX-License-Identifier: GPL-3.0-or-later
// Where a tool's handler goes to have work done: "recognize text with the
// engine chosen", never a program or a model's path. macOS's engine goes
// to the Mac helper; a downloaded one goes to its program, once there are
// downloads. This is also the one place that says which engines a tool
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
};

/** A request for an engine: one of the helper's commands for its area,
 *  with what that command takes. */
export type EngineRequest<C extends HelperCommand> = {
  command: C;
  input: HelperRequests[C];
};

/** Why an engine couldn't take work: its words are the person's. */
export class EngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineError';
  }
}

export class Engines {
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
    });
  }

  /** What every tool with an Engine option offers, for the page. */
  view(): EngineView {
    return Object.fromEntries(
      this.deps.tools.map((tool) => [tool.id, this.offersFor(tool.id)]),
    );
  }

  /**
   * Has `area`'s engine `choice` (the id a run's checked values hold) do
   * `request`. macOS's goes to the helper; a downloaded one isn't there
   * to run yet. Anything else is refused, as is a command not of the area.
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
    if (engine.id !== MACOS) {
      return Promise.reject(
        new EngineError(`${engine.name} isn’t downloaded yet.`),
      );
    }
    return this.deps.run(request.command, request.input, options);
  }
}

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
