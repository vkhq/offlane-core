// SPDX-License-Identifier: GPL-3.0-or-later
// An AI app's connection, once its `hello` has let it in as a grant: from
// then on it speaks MCP, one JSON-RPC message per line, which Offlane's
// bridge relays byte for byte from the app's standard streams. This answers
// discovery, the older `initialize` handshake, `ping`, the tool list and tool
// calls, sends a call's progress while it is open, and stops a call the app
// cancels. A call that goes on longer than the app should wait can be left
// as a task, which the app asks about with `tasks/get` and may cancel; tasks
// belong to the connection that started them and go with it.
//
// Nothing here decides what the app may do. Each tool reaches the core only
// through the connection's own `call`, which goes to the method table as the
// grant, with its scopes, limits and audit, exactly as a framed call would.
// A line the app sends that can't be read is answered and the connection
// kept; a line too long to hold closes it. Closing the connection stops the
// calls under way, never the jobs they started: those are the person's.

import { randomBytes } from 'node:crypto';

import type { CallOutcome } from '../../shared/core/errors';
import type { AuditEntry } from '../api/method';
import type {
  SessionInfo,
  ServeTaken,
  TakenHandler,
  Takeover,
} from '../transport/session';
import {
  answer,
  badParams,
  cancelledId,
  discoverResult,
  eraOf,
  initializeResult,
  LineReader,
  LineTooLong,
  MAX_ANSWER_BYTES,
  MAX_LINE_BYTES,
  McpCode,
  type McpError,
  type McpId,
  type McpRequest,
  modernResult,
  notice,
  progressTokenOf,
  readLine,
  readTaskId,
  readToolCall,
  refusal,
  type ServerInfo,
  tasksDeclared,
} from './protocol';

/** Tool calls one connection may have under way at once. */
export const MAX_CALLS = 64;

/** The longest progress or task status message sent. */
const MAX_PROGRESS_TEXT = 200;

/** Tasks one connection keeps; past it, the oldest is forgotten. */
export const MAX_TASKS = 64;

/** How often the AI app is told to ask about a task. */
export const TASK_POLL_MS = 2_000;

/** A piece of a tool's answer. Only text, for now. */
export type ContentBlock = { type: 'text'; text: string };

/** What a tool gives back. A failure the AI app can act on sets `isError`. */
export type ToolResult = {
  content: ContentBlock[];
  structuredContent?: unknown;
  isError?: boolean;
};

/** How MCP describes a tool's behaviour to the AI app. */
export type ToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

/** Where a task has got, as its work tells it. */
export type TaskPoll =
  | { status: 'working'; message?: string }
  | { status: 'completed'; result: ToolResult }
  | { status: 'cancelled'; message?: string };

/** What a task's work is given each time it is asked about or cancelled. */
export type TaskContext = {
  readonly info: SessionInfo;
  /** Fires when the connection goes. */
  readonly signal: AbortSignal;
  /** Calls a core method as this connection's grant. */
  call(method: string, params?: unknown): Promise<CallOutcome>;
};

/**
 * Work a tool call left going, for the AI app to follow as a task. Each
 * question goes back to the core as the grant, so a task id is never more
 * than a name for what the connection may see anyway.
 */
export type TaskWork = {
  poll(ctx: TaskContext): Promise<TaskPoll>;
  cancel(ctx: TaskContext): Promise<void>;
};

/** A tool's answer: its result, or, where the call allows it, a task. */
export type ToolAnswer = ToolResult | { task: TaskWork };

/** What a tool's call is given. */
export type ToolContext = {
  /** Who is calling: the grant, and its scopes. */
  readonly info: SessionInfo;
  /**
   * Fires when the AI app cancels the call or goes; `cancelledByApp` tells
   * the two apart.
   */
  readonly signal: AbortSignal;
  /** Whether the call may be answered with a task. */
  readonly tasks: boolean;
  /** Calls a core method as this connection's grant. */
  call(method: string, params?: unknown): Promise<CallOutcome>;
  /**
   * Writes to the audit log what the tool refused itself, before asking the
   * core anything: the core's own refusals are written where they are made.
   */
  audit(entry: AuditEntry): void;
  /**
   * Tells the AI app how far the call has got, if it asked to be told. Each
   * value must be more than the last; one that isn't is not sent.
   */
  progress(progress: number, total?: number, message?: string): void;
};

/**
 * One tool as MCP offers it. Its name, description and schema are fixed
 * text of Offlane's own, never built from anything a file or a client
 * supplied.
 */
export type McpTool = {
  name: string;
  title?: string;
  description: string;
  inputSchema: { type: 'object'; [key: string]: unknown };
  annotations?: ToolAnnotations;
  call(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolAnswer>;
};

export type McpEndpointOptions = {
  /** The core's version, given as the server's. */
  version: string;
  /** The tools this connection's grant may see and call. */
  tools: (info: SessionInfo) => readonly McpTool[];
  maxCalls?: number;
  maxLineBytes?: number;
};

const SERVER_NAME = 'offlane';
const SERVER_TITLE = 'Offlane';

const TOO_FAST: McpError = {
  code: McpCode.busy,
  message: 'Too many calls. Try again in a moment.',
};
const TOO_MANY: McpError = {
  code: McpCode.busy,
  message: 'Too many calls at once.',
};
const SAME_ID: McpError = {
  code: McpCode.invalidRequest,
  message: 'A call with this id is already under way.',
};
const NO_METHOD: McpError = {
  code: McpCode.noMethod,
  message: 'No such method.',
};
const NO_TOOL = badParams('No tool has this name.');
const NO_VERSION = badParams(
  'Each request must name its protocol version, or the connection must start with initialize.',
);
const NO_PAGES = badParams('This list has no more pages.');
const NO_TASK = badParams('No task has this id.');
const TASK_OVER = badParams('This task has already ended.');
const WENT_WRONG: McpError = {
  code: McpCode.internal,
  message: 'Something went wrong.',
};
const TOO_LARGE: McpError = {
  code: McpCode.internal,
  message: 'The answer was too large to send.',
};

/** Ids are matched by type as well as value: `1` and `"1"` are two calls. */
const keyOf = (id: McpId) => `${typeof id}:${id}`;

/** Why a call's signal fires when the AI app cancelled it. */
const BY_APP = Symbol('cancelled by the AI app');

/**
 * Whether a call's signal fired because the AI app cancelled the call, not
 * because its connection went. Work the person may want is stopped only
 * for the first: an app that quits leaves its jobs going.
 */
export const cancelledByApp = (signal: AbortSignal) =>
  signal.aborted && signal.reason === BY_APP;

type Task = {
  work: TaskWork;
  createdAt: string;
  updatedAt: string;
  state: TaskPoll;
  /** A question about it under way, which others asked meanwhile share. */
  asking: Promise<TaskPoll> | null;
};

const over = (state: TaskPoll) => state.status !== 'working';

type Call = {
  controller: AbortController;
  token: McpId | null;
  /** The last progress sent, so each one is more than the one before. */
  last: number;
  /** Over: answered, or cancelled by the app. Nothing more is sent for it. */
  over: boolean;
};

/**
 * What serves an AI app's connection once it is let in. Give it to the
 * session as the takeover for the `mcp` kind.
 */
export function mcpEndpoint(options: McpEndpointOptions): ServeTaken {
  const server: ServerInfo = {
    name: SERVER_NAME,
    title: SERVER_TITLE,
    version: options.version,
  };
  return (taken) => new Endpoint(taken, server, options).handler;
}

class Endpoint {
  readonly #taken: Takeover;
  readonly #server: ServerInfo;
  readonly #options: McpEndpointOptions;
  readonly #lines: LineReader;
  /** Calls under way that may still be answered, by id. */
  readonly #calls = new Map<string, Call>();
  /** Calls the app cancelled that are still stopping: they still count. */
  #stopping = 0;
  /** Tasks this connection started, oldest first, by id. */
  readonly #tasks = new Map<string, Task>();
  /** Fires when the connection goes, for questions about tasks. */
  readonly #taskSignal = new AbortController();
  /** Whether the connection opened with `initialize`, and is served so. */
  #legacy = false;
  #closed = false;

  readonly handler: TakenHandler;

  constructor(
    taken: Takeover,
    server: ServerInfo,
    options: McpEndpointOptions,
  ) {
    this.#taken = taken;
    this.#server = server;
    this.#options = options;
    this.#lines = new LineReader(options.maxLineBytes ?? MAX_LINE_BYTES);
    this.handler = {
      data: (chunk) => this.#data(chunk),
      closed: () => this.#close(),
    };
  }

  #data(chunk: Buffer) {
    if (this.#closed) return;
    let lines: Buffer[];
    try {
      lines = this.#lines.push(chunk);
    } catch (error) {
      if (!(error instanceof LineTooLong)) throw error;
      this.#taken.log('An AI app sent a line too long to read; it is closed.');
      this.#taken.close();
      return;
    }
    for (const line of lines) {
      // A message may close the connection; what came after is dropped.
      if (this.#closed) return;
      this.#line(line);
    }
  }

  #write(text: string) {
    if (!this.#closed) this.#taken.write(text);
  }

  #fail(id: McpId | null, error: McpError) {
    this.#write(refusal(id, error));
  }

  /** Sends a result, shaped for the revision the request spoke. */
  #succeed(id: McpId, modern: boolean, result: Record<string, unknown>) {
    let line: string;
    try {
      line = answer(id, modern ? modernResult(result, this.#server) : result);
    } catch {
      // Not JSON: nothing of it can be sent.
      this.#fail(id, WENT_WRONG);
      return;
    }
    if (Buffer.byteLength(line) > MAX_ANSWER_BYTES) {
      this.#fail(id, TOO_LARGE);
      return;
    }
    this.#write(line);
  }

  #line(line: Buffer) {
    const read = readLine(line);
    // Every line counts, whatever becomes of it, so asking for methods that
    // don't exist, or sending what can't be read, is no way round the limit.
    // Over it, a request is told; anything else is dropped unanswered.
    if (
      !this.#taken.allow(
        read.type === 'request' ? read.request.method : undefined,
      )
    ) {
      if (read.type === 'request') this.#fail(read.request.id, TOO_FAST);
      return;
    }
    switch (read.type) {
      case 'invalid':
        this.#fail(read.id, read.error);
        return;
      case 'response':
        // The core asks the app nothing, so there is nothing to match it to.
        return;
      case 'notification':
        if (read.notification.method === 'notifications/cancelled') {
          this.#cancel(read.notification.params);
        }
        // Others (`notifications/initialized` among them) ask for nothing.
        return;
      case 'request':
        this.#request(read.request);
    }
  }

  #request(request: McpRequest) {
    const { id, method, params } = request;
    if (this.#calls.has(keyOf(id))) {
      this.#fail(id, SAME_ID);
      return;
    }

    if (method === 'initialize') {
      // The revision before this one: the connection is served that way
      // from now on, as the protocol says such a connection is.
      this.#legacy = true;
      this.#succeed(id, false, initializeResult(this.#server));
      return;
    }

    const era = eraOf(params);
    if (era.era === 'refused') {
      this.#fail(id, era.error);
      return;
    }
    const modern = era.era === 'modern';
    // `ping` may come before `initialize` in the revision before.
    if (!modern && !this.#legacy && method !== 'ping') {
      this.#fail(id, NO_VERSION);
      return;
    }

    switch (method) {
      case 'server/discover':
        if (!modern) {
          this.#fail(id, NO_VERSION);
          return;
        }
        this.#write(answer(id, discoverResult(this.#server)));
        return;
      case 'ping':
        this.#succeed(id, modern, {});
        return;
      case 'tools/list':
        this.#list(id, modern, params);
        return;
      case 'tools/call':
        this.#call(id, modern, params);
        return;
      case 'tasks/get':
        this.#getTask(id, modern, params);
        return;
      case 'tasks/cancel':
        this.#cancelTask(id, modern, params);
        return;
      default:
        this.#fail(id, NO_METHOD);
    }
  }

  #tools(): readonly McpTool[] {
    return this.#options.tools(this.#taken.info);
  }

  #list(id: McpId, modern: boolean, params: Record<string, unknown>) {
    // Every tool fits on one page, so no cursor is ever given out.
    if (params.cursor !== undefined) {
      this.#fail(id, NO_PAGES);
      return;
    }
    let tools: readonly McpTool[];
    try {
      tools = this.#tools();
    } catch {
      this.#fail(id, WENT_WRONG);
      return;
    }
    const listed = tools.map((tool) => ({
      name: tool.name,
      ...(tool.title !== undefined && { title: tool.title }),
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.annotations !== undefined && { annotations: tool.annotations }),
    }));
    this.#succeed(
      id,
      modern,
      modern
        ? // The list is this grant's own, and changes with it.
          { tools: listed, ttlMs: 0, cacheScope: 'private' }
        : { tools: listed },
    );
  }

  #call(id: McpId, modern: boolean, params: Record<string, unknown>) {
    const asked = readToolCall(params);
    if ('code' in asked) {
      this.#fail(id, asked);
      return;
    }
    let tool: McpTool | undefined;
    try {
      tool = this.#tools().find((one) => one.name === asked.name);
    } catch {
      this.#fail(id, WENT_WRONG);
      return;
    }
    if (!tool) {
      // An AI app asking for a tool it wasn't shown is refused like any
      // other call it may not make, and written down so.
      this.#taken.audit({
        method: 'tools/call',
        tool: asked.name,
        outcome: 'refused',
      });
      this.#fail(id, NO_TOOL);
      return;
    }
    if (
      this.#calls.size + this.#stopping >=
      (this.#options.maxCalls ?? MAX_CALLS)
    ) {
      this.#fail(id, TOO_MANY);
      return;
    }

    const controller = new AbortController();
    // Only a client of the current revision that says it takes tasks is
    // given one.
    const tasks = modern && tasksDeclared(params);
    const call: Call = {
      controller,
      token: progressTokenOf(params),
      last: Number.NEGATIVE_INFINITY,
      over: false,
    };
    const key = keyOf(id);
    this.#calls.set(key, call);
    const ctx: ToolContext = {
      info: this.#taken.info,
      signal: controller.signal,
      tasks,
      call: (method, callParams) =>
        this.#taken.call(method, callParams, controller.signal),
      audit: (entry) => this.#taken.audit(entry),
      progress: (progress, total, message) =>
        this.#progress(call, progress, total, message),
    };

    let running: Promise<ToolAnswer>;
    try {
      running = tool.call(asked.args, ctx);
    } catch (error) {
      running = Promise.reject(error);
    }
    void running
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      )
      .then((outcome) => {
        const cancelled = call.over;
        call.over = true;
        if (cancelled) {
          this.#stopping -= 1;
          return;
        }
        this.#calls.delete(key);
        if ('error' in outcome) {
          this.#taken.log(`An MCP tool failed: ${describe(outcome.error)}`);
          this.#fail(id, WENT_WRONG);
          return;
        }
        const answered = outcome.result;
        if ('task' in answered) {
          if (!tasks) {
            this.#taken.log(
              'An MCP tool gave a task to a call that takes none.',
            );
            this.#fail(id, WENT_WRONG);
            return;
          }
          this.#startTask(id, answered.task);
          return;
        }
        this.#succeed(id, modern, resultOf(answered));
      })
      .catch(() => this.#taken.close());
  }

  #progress(call: Call, progress: number, total?: number, message?: string) {
    if (call.over || call.token === null || this.#closed) return;
    if (!Number.isFinite(progress) || progress <= call.last) return;
    if (total !== undefined && !(Number.isFinite(total) && total >= 0)) return;
    call.last = progress;
    this.#write(
      notice('notifications/progress', {
        progressToken: call.token,
        progress,
        ...(total !== undefined && { total }),
        ...(typeof message === 'string' &&
          message.length > 0 && {
            message: message.slice(0, MAX_PROGRESS_TEXT),
          }),
      }),
    );
  }

  /**
   * The app no longer wants an answer: the call is told to stop, and nothing
   * more is sent for it. A job it started is the person's, and the tool
   * decides whether stopping the call stops it.
   */
  #cancel(params: Record<string, unknown>) {
    const id = cancelledId(params);
    if (id === null) return;
    const key = keyOf(id);
    const call = this.#calls.get(key);
    if (!call || call.over) return;
    call.over = true;
    this.#calls.delete(key);
    // Still counted until it has stopped, so cancelling is no way to run
    // more at once than the limit.
    this.#stopping += 1;
    call.controller.abort(BY_APP);
  }

  #taskContext(): TaskContext {
    const signal = this.#taskSignal.signal;
    return {
      info: this.#taken.info,
      signal,
      call: (method, params) => this.#taken.call(method, params, signal),
    };
  }

  /** Keeps a call's work as a task, and tells the app its id. */
  #startTask(id: McpId, work: TaskWork) {
    if (this.#closed) return;
    // Past the limit the oldest task that has ended is forgotten, or the
    // oldest of all: its work goes on, only its id is let go of.
    if (this.#tasks.size >= MAX_TASKS) {
      let oldest: string | undefined;
      for (const [taskId, task] of this.#tasks) {
        oldest ??= taskId;
        if (over(task.state)) {
          oldest = taskId;
          break;
        }
      }
      if (oldest !== undefined) this.#tasks.delete(oldest);
    }
    const taskId = `tsk_${randomBytes(16).toString('base64url')}`;
    const now = new Date().toISOString();
    const task: Task = {
      work,
      createdAt: now,
      updatedAt: now,
      state: { status: 'working' },
      asking: null,
    };
    this.#tasks.set(taskId, task);
    this.#write(
      answer(id, {
        ...modernResult(taskFields(taskId, task), this.#server),
        resultType: 'task',
      }),
    );
  }

  /** Asks a task's work where it has got; an ended task is never asked again. */
  #ask(task: Task): Promise<TaskPoll> {
    if (over(task.state)) return Promise.resolve(task.state);
    task.asking ??= task.work
      .poll(this.#taskContext())
      .then((state) => {
        if (!over(task.state)) {
          if (
            state.status !== task.state.status ||
            messageOf(state) !== messageOf(task.state)
          ) {
            task.updatedAt = new Date().toISOString();
          }
          task.state = state;
        }
        return task.state;
      })
      .finally(() => {
        task.asking = null;
      });
    return task.asking;
  }

  #getTask(id: McpId, modern: boolean, params: Record<string, unknown>) {
    const taskId = readTaskId(params);
    if (typeof taskId !== 'string') {
      this.#fail(id, taskId);
      return;
    }
    const task = this.#tasks.get(taskId);
    if (!task || !modern) {
      this.#fail(id, NO_TASK);
      return;
    }
    this.#ask(task)
      .then(
        () => this.#succeed(id, true, taskFields(taskId, task)),
        (error: unknown) => {
          this.#taken.log(`An MCP task couldn't be asked: ${describe(error)}`);
          this.#fail(id, WENT_WRONG);
        },
      )
      .catch(() => this.#taken.close());
  }

  /**
   * Stops a task's work. It is told to stop at once; whether it has, the app
   * learns as it asks.
   */
  #cancelTask(id: McpId, modern: boolean, params: Record<string, unknown>) {
    const taskId = readTaskId(params);
    if (typeof taskId !== 'string') {
      this.#fail(id, taskId);
      return;
    }
    const task = this.#tasks.get(taskId);
    if (!task || !modern) {
      this.#fail(id, NO_TASK);
      return;
    }
    if (over(task.state)) {
      this.#fail(id, TASK_OVER);
      return;
    }
    let stopping: Promise<void>;
    try {
      stopping = task.work.cancel(this.#taskContext());
    } catch (error) {
      stopping = Promise.reject(error);
    }
    stopping
      .then(
        () => this.#succeed(id, true, {}),
        (error: unknown) => {
          this.#taken.log(
            `An MCP task couldn't be stopped: ${describe(error)}`,
          );
          this.#fail(id, WENT_WRONG);
        },
      )
      .catch(() => this.#taken.close());
  }

  #close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const call of this.#calls.values()) {
      call.over = true;
      call.controller.abort();
    }
    this.#calls.clear();
    // Tasks go with the connection; the work they named goes on.
    this.#tasks.clear();
    this.#taskSignal.abort();
  }
}

const messageOf = (state: TaskPoll) =>
  'message' in state ? state.message : undefined;

/** What the app is told of a task: where it has got, and its result once
 *  it has one. */
function taskFields(taskId: string, task: Task): Record<string, unknown> {
  const { state } = task;
  const message = messageOf(state);
  return {
    taskId,
    status: state.status,
    ...(typeof message === 'string' &&
      message.length > 0 && {
        statusMessage: message.slice(0, MAX_PROGRESS_TEXT),
      }),
    createdAt: task.createdAt,
    lastUpdatedAt: task.updatedAt,
    // Kept while the connection lasts, not for a set time.
    ttlMs: null,
    pollIntervalMs: TASK_POLL_MS,
    ...(state.status === 'completed' && {
      result: { ...resultOf(state.result), resultType: 'complete' },
    }),
  };
}

const describe = (error: unknown) =>
  error instanceof Error ? error.name : typeof error;

/** A tool's answer, with only the fields MCP defines for it. */
function resultOf(result: ToolResult): Record<string, unknown> {
  return {
    content: Array.isArray(result.content) ? result.content : [],
    ...(result.structuredContent !== undefined && {
      structuredContent: result.structuredContent,
    }),
    ...(result.isError === true && { isError: true }),
  };
}
