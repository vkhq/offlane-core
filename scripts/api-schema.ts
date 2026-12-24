// SPDX-License-Identifier: GPL-3.0-or-later
// Writes dist/core-api.schema.json: the whole of what a client can say to the
// core and hear back, as one JSON Schema, so a client in any language can
// make its types from it rather than copy them by hand. It is read from the
// code itself with the TypeScript compiler: every method added to the core's
// method table (its name, the one scope it needs, what its params check gives
// and what it answers), every topic's payload, the challenge and `hello`, the
// calls the connection answers itself, the messages and the error codes.
//
// What a method is checked to have is described, which for nearly every
// method is what a client sends. The few whose check turns what was sent into
// something else are named in WIRE_PARAMS, with the shape actually sent.
//
// The same file checks a message against the schema (`messageProblems`), so
// tests can hold every message they see to it, and so can any client.

import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import ts from 'typescript';

import { version } from '../package.json';
import { errorCodes } from '../shared/core/errors';
import {
  clientKinds,
  clientRule,
  type ClientKind,
  scopesFor,
} from '../shared/core/principal';
import { grantableScopes, scopes } from '../shared/core/scopes';
import { LAGGED_TOPIC, topicNames, topicRules } from '../shared/core/topics';
import { MAX_SENT_BYTES, MAX_SENT_TEXT } from '../shared/pdf/signatures';
import {
  LAUNCHER_IN_APP,
  LAUNCHER_SECRET_ACCOUNT,
  LAUNCHER_SECRET_SERVICE,
} from '../src/lifecycle/launcherSecret';
import {
  SHORTCUTS_IN_APP,
  SHORTCUTS_SECRET_ACCOUNT,
  SHORTCUTS_SECRET_SERVICE,
} from '../src/lifecycle/shortcutsSecret';
import { LAUNCHER_ID } from '../src/native/peer';
import { DEV_SECRET_FILE } from '../src/serve';
import { DEV_SECRET_ENV, PROTOCOL } from '../src/transport/handshake';

/** Said where a type holds bytes, which no JSON message carries. */
export const BYTES_WORDS = 'Bytes never go in a JSON message.';

/** Where the schema goes, under dist/. */
export const SCHEMA_FILE = 'core-api.schema.json';

/** A JSON Schema, as far as this file writes and reads one. */
export type Schema = {
  $ref?: string;
  type?:
    | 'string'
    | 'number'
    | 'integer'
    | 'boolean'
    | 'null'
    | 'object'
    | 'array';
  const?: unknown;
  enum?: unknown[];
  anyOf?: Schema[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: Schema | boolean;
  maxProperties?: number;
  items?: Schema | false;
  prefixItems?: Schema[];
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  not?: Schema;
  description?: string;
};

/** One method, as the schema tells it. `params` is absent for a method
 *  that takes none, which a client calls with no params or `{}`. */
export type MethodSchema = { scope: string; params?: Schema; result: Schema };

/** One topic: the scope it needs (none for `lagged`, which any connection
 *  that follows something may be told), how it is sent and what it carries. */
export type TopicSchema = { scope?: string; kind: string; data: Schema };

/** One kind of client `hello` may name: what it becomes, which program
 *  it must be, what it proves and the scopes it holds. */
export type ClientSchema = {
  principal: string;
  /** The program the core must find on the other end of the socket. */
  program: string;
  /** Whether `hello.key` must be an access key of an active grant. */
  key: boolean;
  /** Whether a packaged core asks for `hello.proof`, the challenge's answer. */
  proof: boolean;
  /** The scopes it holds; for a grant, the most it may. */
  scopes: string[];
  description: string;
};

/** One message of a recorded conversation, and which end sent it. */
export type FixtureMessage = { from: 'client' | 'core'; message: unknown };

/** The launcher's fixture messages: a session with the launcher's test
 *  server, recorded from the socket, in order. */
export const LAUNCHER_MESSAGES = 'tests/fixtures/launcher/messages.json';

/** The fixture messages of the project at `root`. */
export function launcherMessages(root: string): FixtureMessage[] {
  const read = JSON.parse(
    readFileSync(path.join(root, LAUNCHER_MESSAGES), 'utf8'),
  ) as { messages?: unknown };
  if (!Array.isArray(read.messages)) {
    throw new Error(`${LAUNCHER_MESSAGES} holds no messages.`);
  }
  return read.messages as FixtureMessage[];
}

export type ApiSchema = {
  $schema: string;
  $id: string;
  title: string;
  description: string;
  version: string;
  protocol: { lowest: number; highest: number };
  framing: Record<string, unknown>;
  errors: Record<string, number>;
  scopes: string[];
  connection: {
    challenge: Schema;
    hello: { params: Schema; result: Schema };
    subscribe: { params: Schema; result: Schema };
    unsubscribe: { params: Schema; result: Schema };
    cancel: { params: Schema };
    event: { params: Schema };
    clients: Record<string, ClientSchema>;
    development: { variable: string; file: string; description: string };
    /** Where a packaged launcher finds the secret it answers with. */
    launcherSecret: {
      service: string;
      account: string;
      /** Which keychain: the person's login keychain. */
      keychain: 'login';
      /** Where the launcher the item trusts is, inside Offlane.app. */
      launcher: string;
      description: string;
    };
    /** Where a packaged extension for Shortcuts finds its own. */
    shortcutsSecret: {
      service: string;
      account: string;
      keychain: 'login';
      /** Where the extension the item trusts is, inside Offlane.app. */
      extension: string;
      description: string;
    };
  };
  methods: Record<string, MethodSchema>;
  topics: Record<string, TopicSchema>;
  /** Whole conversations, as examples of what is said and in what order. */
  examples: {
    launcher: { description: string; messages: FixtureMessage[] };
  };
  $defs: Record<string, Schema>;
};

/** Which program each requirement names, in words for another language. */
const PROGRAMS: Record<string, string> = {
  offlane: "Offlane's own signed binary (the core's own team and identifier).",
  launcher: `Offlane's signed launcher (the core's own team, identifier ${LAUNCHER_ID}).`,
  bridge:
    "Offlane's signed bridge or command line tool (the core's own team, its identifier with .mcp after it).",
  shortcuts:
    "Offlane's signed extension for Shortcuts (the core's own team, its identifier with .shortcuts after it).",
};

const CLIENT_WORDS: Record<ClientKind, string> = {
  app: "Offlane's desktop app.",
  launcher:
    "Offlane's launcher, on a connection of its own: its service and the tool list, nothing else.",
  mcp: "An AI app, through Offlane's bridge, let in by the grant its key belongs to.",
  cli: "Offlane's command line, let in by the grant its key belongs to.",
  shortcuts:
    "Offlane's extension for Shortcuts: its actions and the tool list, nothing else.",
};

/** Every kind of client the core lets in, from the principal table. */
function clientsSchema(): Record<string, ClientSchema> {
  const out: Record<string, ClientSchema> = {};
  for (const kind of clientKinds) {
    const rule = clientRule(kind);
    if (!rule) continue;
    const held =
      rule.principal === 'grant'
        ? grantableScopes
        : [...scopesFor({ kind: rule.principal })];
    out[kind] = {
      principal: rule.principal,
      program: PROGRAMS[rule.peer],
      key: rule.key,
      // Every kind without a key is one of Offlane's own programs, which a
      // packaged core also asks to answer its challenge.
      proof: !rule.key,
      scopes: scopes.filter((scope) => held.includes(scope)),
      description: CLIENT_WORDS[kind],
    };
  }
  return out;
}

/**
 * Numbers that are counts on the wire: whole, and never below 0, as the
 * core checks them. TypeScript has one type for every number, so they are
 * named here, by the type or the method's params they are in; one that is
 * no longer there stops the schema being written, so this never goes stale.
 */
export const COUNTS: Readonly<{
  types: Readonly<Record<string, readonly string[]>>;
  params: Readonly<Record<string, readonly string[]>>;
}> = {
  types: { NativeSearchAnswer: ['seq', 'part'] },
  params: { 'launcher.native.search': ['seq'] },
};

/** Said of text that is bytes. */
const BASE64_WORDS = 'Bytes as standard base64, padded.';

/**
 * Text in a method's params that is bytes, by the path to it, with what is
 * said of it: TypeScript's type says only that it is text. As with COUNTS,
 * one that is no longer there stops the schema being written.
 */
export const BASE64: Readonly<Record<string, readonly [string, string]>> = {
  'meetings.append': ['data', BASE64_WORDS],
  'pad.picturePart': ['data', BASE64_WORDS],
  'recordings.append': ['data', BASE64_WORDS],
  'shortcuts.write': ['data', BASE64_WORDS],
  'signatures.add': [
    'signature.png',
    `${BASE64_WORDS} A PNG of at most ${MAX_SENT_BYTES} bytes, ${MAX_SENT_TEXT} characters as base64.`,
  ],
};

/** A whole number, 0 or more. */
const COUNT: Schema = { type: 'integer', minimum: 0 };

/** Makes each of `fields` of an object's schema a count. */
function countsIn(
  object: Schema | undefined,
  fields: readonly string[],
  where: string,
): void {
  for (const field of fields) {
    const property = object?.properties?.[field];
    if (property?.type !== 'number' && property?.type !== 'integer') {
      throw new Error(`${where} has no number ${field} to make a count.`);
    }
    object!.properties![field] = { ...COUNT };
  }
}

/**
 * The methods whose params check gives something other than what the client
 * sends, with a type that says what is sent. Each is written against the
 * types its check reads, so it changes with them.
 */
export const WIRE_PARAMS: Readonly<Record<string, string>> = {
  'tools.run': `{
    toolId: string;
    files?: FileRef[];
    links?: string[];
    outputs?: unknown;
    values?: unknown;
    attachments?: Record<string, FileRef>;
    shown?: unknown;
  }`,
  'tools.renameInfo': '{ files: FileRef[] }',
  'tools.saveTargets': `{
    toolId?: string;
    files?: FileRef[];
    links?: string[];
    outputs?: unknown;
  }`,
  'jobs.makePreview': `{
    id: string;
    toolId: string;
    media: unknown;
    values?: unknown;
    attachments?: Record<string, string>;
    pieces?: boolean;
  }`,
  // The preview's first piece is what no start says.
  'jobs.previewBytes': '{ id: string; start?: number }',
  // Every field but the name may be left out, and is filled in by the check.
  'grants.create': 'Partial<GrantDraft> & { name: string }',
  'grants.update': '{ id: string } & Partial<GrantDraft>',
  'grants.revoke': '{ id: string }',
  'grants.rotate': '{ id: string }',
  'recordings.begin': '{ type: string }',
  // A piece's bytes, as base64: a client sends only JSON.
  'recordings.append': '{ id: string; data: string }',
  // A piece's samples, as base64, and where in its stream it starts.
  'meetings.append': `{
    id: string;
    source: 'microphone' | 'system';
    at: number;
    data: string;
  }`,
  // A part of a picture, as base64.
  'pad.picturePart': '{ upload: string; data: string }',
  // A signature's picture is a PNG, as padded base64.
  'signatures.add': `{
    signature: { label: string; kind: SignatureKind; png: string; keep: boolean };
  }`,
  // A piece of a file, as base64, and where in the file it starts.
  'shortcuts.write': `{
    task: string;
    file: number;
    offset: number;
    data: string;
  }`,
  // The first track, with its picture, is what nothing says.
  'media.prepare': '{ media: PlayRef; track?: number; alone?: boolean }',
  // The whole GIF is what no start says.
  'jobs.gifBytes': '{ id: string; start?: number }',
  'dl.entryThumbnail': '{ token: string; index: number }',
  // A held row's id, or a tool's with the id of a file listed for it:
  // one or the other, never both.
  'launcher.saveTargets': `{
    row?: string;
    tool?: string;
    file?: string;
    elsewhere?: boolean;
  }`,
  // Not forcing is what nothing at all says.
  'core.stop': '{ force?: boolean }',
  'core.restart': '{ force?: boolean; whenIdle?: boolean }',
  'core.quit': '{ force?: boolean }',
};

// --- Reading the code --------------------------------------------------------

/** What is found of one method in the code. */
type FoundMethod = {
  name: string;
  /** The fields its params may hold, when its check is made by naming them
   *  (`fields('id', 'page')`), as the PDF and signature methods' are. */
  fields: string[] | null;
  scope: string;
  params: ts.Type | null;
  result: ts.Type;
  where: string;
};

const SOURCE_DIRS = ['src', 'shared', 'tools'];

const inSource = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return (
    !relative.startsWith('..') &&
    SOURCE_DIRS.some((dir) => relative.startsWith(dir + path.sep))
  );
};

/** The text of a string literal, or null for anything else. */
const literalText = (node: ts.Node | undefined): string | null =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : null;

/** A property of an object literal, by name. */
const propertyOf = (
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.Expression | undefined => {
  for (const property of object.properties) {
    if (property.name?.getText() !== name) continue;
    if (ts.isPropertyAssignment(property)) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property)) return property.name;
  }
  return undefined;
};

/**
 * The fields a params check takes, when it is made by naming them, as
 * `fields('id', 'page')` or `field('id')`: whatever else it then checks, a
 * client sends an object of those fields and no others.
 */
const namedFields = (
  checker: ts.TypeChecker,
  given: ts.Expression | undefined,
): string[] | null => {
  let node = given;
  // A check made once and named, as `const none = fields()`.
  if (node && ts.isIdentifier(node)) {
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    node =
      declaration && ts.isVariableDeclaration(declaration)
        ? declaration.initializer
        : undefined;
  }
  if (
    !node ||
    !ts.isCallExpression(node) ||
    !ts.isIdentifier(node.expression) ||
    !/^fields?$/.test(node.expression.text)
  ) {
    return null;
  }
  const names = node.arguments.map((argument) => literalText(argument));
  return names.every((name) => name !== null) ? (names as string[]) : null;
};

/** The function a call calls, when it is one declared in our code. */
const calledFunction = (
  checker: ts.TypeChecker,
  call: ts.CallExpression,
): ts.SignatureDeclaration | null => {
  const declaration = checker.getResolvedSignature(call)?.getDeclaration();
  return declaration && !ts.isJSDocSignature(declaration) ? declaration : null;
};

/** Whether a declaration is `defineMethod` in src/api/method.ts. */
const isDefineMethod = (declaration: ts.SignatureDeclaration | null) =>
  !!declaration &&
  ts.isFunctionDeclaration(declaration) &&
  declaration.name?.text === 'defineMethod' &&
  declaration.getSourceFile().fileName.endsWith('/src/api/method.ts');

/** Whether a declaration is `Registry.add` in src/api/registry.ts. */
const isRegistryAdd = (declaration: ts.SignatureDeclaration | null) =>
  !!declaration &&
  ts.isMethodDeclaration(declaration) &&
  declaration.name.getText() === 'add' &&
  declaration.getSourceFile().fileName.endsWith('/src/api/registry.ts');

/** What a function's `params` gives, from the function's type. */
const returnOf = (checker: ts.TypeChecker, type: ts.Type): ts.Type | null => {
  const signature = type.getCallSignatures()[0];
  return signature ? checker.getReturnTypeOfSignature(signature) : null;
};

/** The type of a property of `type`, at `at`. */
const propertyType = (
  checker: ts.TypeChecker,
  type: ts.Type,
  name: string,
  at: ts.Node,
): ts.Type | null => {
  const symbol = checker.getPropertyOfType(type, name);
  return symbol ? checker.getTypeOfSymbolAtLocation(symbol, at) : null;
};

const isUnknown = (type: ts.Type | null) =>
  !type || (type.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any)) !== 0;

/** P and R of something shaped as a method: its `params` and `run`. */
const methodTypes = (
  checker: ts.TypeChecker,
  type: ts.Type,
  at: ts.Node,
): { params: ts.Type | null; result: ts.Type | null } => {
  const params = propertyType(checker, type, 'params', at);
  const run = propertyType(checker, type, 'run', at);
  const ran = run && returnOf(checker, run);
  return {
    params: params && returnOf(checker, params),
    result: (ran && checker.getAwaitedType(ran)) || ran,
  };
};

const NOTHING = ts.TypeFlags.Undefined | ts.TypeFlags.Void;

/** A method's params, or null when it takes none. */
const paramsOrNone = (type: ts.Type | null): ts.Type | null =>
  type && (type.flags & NOTHING) !== 0 ? null : type;

/**
 * Every method in the code: each `defineMethod({...})` or `registry.add({...})`
 * whose name is written in it, and each call of a helper of ours that makes a
 * method from a name it is given (as `launcherMethod('launcher.state', …)`).
 */
function findMethods(program: ts.Program, root: string): FoundMethod[] {
  const checker = program.getTypeChecker();
  const found: FoundMethod[] = [];
  /** Helpers that make a method from a name: their declaration → the
   *  index of that argument, and the scope they give. */
  const helpers = new Map<ts.Node, { index: number; scope: string }>();

  const sources = program
    .getSourceFiles()
    .filter((file) => inSource(root, file.fileName));

  const where = (node: ts.Node) => {
    const file = node.getSourceFile();
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    return `${path.relative(root, file.fileName)}:${line + 1}`;
  };

  // First the helpers: a defineMethod whose name is a parameter of the
  // function around it.
  const findHelpers = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      isDefineMethod(calledFunction(checker, node))
    ) {
      const object = node.arguments[0];
      if (object && ts.isObjectLiteralExpression(object)) {
        const name = propertyOf(object, 'name');
        const scope = literalText(propertyOf(object, 'scope'));
        let around: ts.Node | undefined = node.parent;
        while (around && !ts.isFunctionLike(around)) around = around.parent;
        if (
          name &&
          ts.isIdentifier(name) &&
          around &&
          ts.isFunctionLike(around)
        ) {
          const index = around.parameters.findIndex(
            (parameter) => parameter.name.getText() === name.text,
          );
          if (index >= 0 && scope) helpers.set(around, { index, scope });
        }
      }
    }
    ts.forEachChild(node, findHelpers);
  };
  for (const source of sources) findHelpers(source);

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = calledFunction(checker, node);
      const first = node.arguments[0];
      if (
        (isDefineMethod(callee) || isRegistryAdd(callee)) &&
        first &&
        ts.isObjectLiteralExpression(first)
      ) {
        const name = literalText(propertyOf(first, 'name'));
        const scope = literalText(propertyOf(first, 'scope'));
        if (name !== null) {
          if (scope === null) {
            throw new Error(`${where(node)}: ${name} names no scope in place.`);
          }
          const types = methodTypes(
            checker,
            checker.getTypeAtLocation(first),
            first,
          );
          if (!types.result)
            throw new Error(`${where(node)}: ${name} has no run.`);
          found.push({
            name,
            fields: namedFields(checker, propertyOf(first, 'params')),
            scope,
            params: paramsOrNone(types.params),
            result: types.result,
            where: where(node),
          });
        }
      } else if (callee && helpers.has(callee)) {
        const helper = helpers.get(callee)!;
        const name = literalText(node.arguments[helper.index]);
        if (name === null) {
          throw new Error(
            `${where(node)}: a method's name must be written here.`,
          );
        }
        const signature = checker.getResolvedSignature(node)!;
        let types = methodTypes(
          checker,
          checker.getReturnTypeOfSignature(signature),
          node,
        );
        if (isUnknown(types.params) || isUnknown(types.result)) {
          // The helper hands back a method typed loosely; its arguments,
          // as this call fills them in, say what the method takes.
          const byName = (wanted: string) => {
            const parameter = signature.parameters.find(
              (each) => each.name === wanted,
            );
            return parameter ? checker.getTypeOfSymbol(parameter) : null;
          };
          const params = byName('params');
          const run = byName('run');
          const ran = run && returnOf(checker, run);
          types = {
            params: params && returnOf(checker, params),
            result: (ran && checker.getAwaitedType(ran)) || ran,
          };
        }
        if (!types.result)
          throw new Error(`${where(node)}: ${name} has no run.`);
        found.push({
          name,
          fields: null,
          scope: helper.scope,
          params: paramsOrNone(types.params),
          result: types.result,
          where: where(node),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const source of sources) visit(source);

  const seen = new Map<string, string>();
  for (const method of found) {
    const before = seen.get(method.name);
    if (before) {
      throw new Error(
        `${method.name} is made twice: ${before} and ${method.where}.`,
      );
    }
    seen.set(method.name, method.where);
  }
  return found;
}

/** What `hub.emit(topic, data)` is called with across the core: each
 *  topic's payload types. */
function findEmits(program: ts.Program, root: string): Map<string, ts.Type[]> {
  const checker = program.getTypeChecker();
  const emits = new Map<string, ts.Type[]>();
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'emit' &&
      node.arguments.length === 2
    ) {
      const declaration = calledFunction(checker, node);
      if (
        declaration &&
        declaration.getSourceFile().fileName.endsWith('/src/api/events.ts')
      ) {
        const topic = checker.getTypeAtLocation(node.arguments[0]);
        if (!topic.isStringLiteral()) {
          throw new Error(
            'An event is emitted with a topic not written in place.',
          );
        }
        const list = emits.get(topic.value) ?? [];
        list.push(checker.getTypeAtLocation(node.arguments[1]));
        emits.set(topic.value, list);
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const source of program.getSourceFiles()) {
    if (inSource(root, source.fileName)) visit(source);
  }
  return emits;
}

// --- Types to schemas --------------------------------------------------------

/** Turns TypeScript types into schemas, naming the types that have names so
 *  each is written once, in $defs. The Offlane folder's description of its
 *  saved forms is made by it too (./folder-forms.ts). */
export class Converter {
  readonly defs: Record<string, Schema> = {};
  readonly #checker: ts.TypeChecker;
  readonly #names = new Map<ts.Type, string>();
  readonly #taken = new Set<string>();
  readonly #inline = new Set<ts.Type>();
  readonly #mapped: boolean;

  /** `mapped` gives the fields a mapped type makes their own types, rather
   *  than any value. */
  constructor(checker: ts.TypeChecker, options: { mapped?: boolean } = {}) {
    this.#checker = checker;
    this.#mapped = options.mapped ?? false;
  }

  /** The schema of a type, with `undefined` taken out of it. */
  schema(type: ts.Type, depth = 0): Schema {
    if (depth > 64) return {};
    const named = this.#nameOf(type);
    if (named) {
      if (!this.#names.has(type)) {
        this.#names.set(type, named);
        this.defs[named] = {};
        this.defs[named] = this.#plain(type, depth + 1);
      }
      return { $ref: `#/$defs/${this.#names.get(type)}` };
    }
    // A type with no name of its own that contains itself is cut short, so
    // the schema stays finite.
    if (this.#inline.has(type)) return {};
    this.#inline.add(type);
    try {
      return this.#plain(type, depth + 1);
    } finally {
      this.#inline.delete(type);
    }
  }

  /** Whether a type may be left out: undefined, void or unions with them. */
  optional(type: ts.Type): boolean {
    if (type.flags & NOTHING) return true;
    return (
      type.isUnion() && type.types.some((part) => (part.flags & NOTHING) !== 0)
    );
  }

  /** The name a type is kept under in $defs, or null to write it in place. */
  #nameOf(type: ts.Type): string | null {
    const known = this.#names.get(type);
    if (known) return known;
    let symbol: ts.Symbol | undefined;
    if (type.aliasSymbol && !type.aliasTypeArguments?.length) {
      symbol = type.aliasSymbol;
    } else if (
      !type.aliasSymbol &&
      type.flags & ts.TypeFlags.Object &&
      (type as ts.ObjectType).objectFlags & ts.ObjectFlags.Interface &&
      !(type as ts.InterfaceType).typeParameters?.length
    ) {
      symbol = type.getSymbol();
    }
    if (!symbol) return null;
    const declaration = symbol.declarations?.[0];
    // Only our own types are named; the language's are written in place.
    if (!declaration || declaration.getSourceFile().isDeclarationFile)
      return null;
    let name = symbol.name.replace(/[^A-Za-z0-9_]/g, '');
    if (!name) return null;
    const base = name;
    for (let n = 2; this.#taken.has(name); n += 1) name = `${base}${n}`;
    this.#taken.add(name);
    return name;
  }

  #plain(type: ts.Type, depth: number): Schema {
    const checker = this.#checker;
    const flags = type.flags;
    if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return {};
    if (flags & ts.TypeFlags.Never) return { not: {} };
    if (flags & ts.TypeFlags.Null) return { type: 'null' };
    // Undefined alone is what JSON writes as null, in an answer.
    if (flags & NOTHING) return { type: 'null' };
    if (flags & ts.TypeFlags.Boolean) return { type: 'boolean' };
    if (flags & ts.TypeFlags.BooleanLiteral) {
      return { const: checker.typeToString(type) === 'true' };
    }
    if (type.isStringLiteral()) return { const: type.value };
    if (type.isNumberLiteral()) return { const: type.value };
    if (flags & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral)) {
      return { type: 'string' };
    }
    if (flags & ts.TypeFlags.StringMapping) return { type: 'string' };
    if (flags & ts.TypeFlags.Number) return { type: 'number' };
    if (flags & (ts.TypeFlags.BigInt | ts.TypeFlags.ESSymbolLike)) {
      return { not: {} };
    }
    if (flags & ts.TypeFlags.TypeParameter) {
      const constraint = checker.getBaseConstraintOfType(type);
      return constraint && constraint !== type
        ? this.schema(constraint, depth)
        : {};
    }
    if (type.isUnion()) return this.#union(type.types, depth);
    if (type.isIntersection()) {
      // A primitive with a brand on it is that primitive on the wire.
      const primitive = type.types.find(
        (part) => !(part.flags & ts.TypeFlags.Object),
      );
      if (primitive) return this.schema(primitive, depth);
      return this.#object(type, depth);
    }
    if (flags & ts.TypeFlags.Object) return this.#object(type, depth);
    return {};
  }

  #union(parts: readonly ts.Type[], depth: number): Schema {
    const kept = parts.filter((part) => !(part.flags & NOTHING));
    if (kept.length === 0) return { type: 'null' };
    // true | false is how TypeScript holds `boolean`.
    const trues = kept.filter(
      (part) => part.flags & ts.TypeFlags.BooleanLiteral,
    );
    const rest = kept.filter(
      (part) => !(part.flags & ts.TypeFlags.BooleanLiteral),
    );
    const schemas: Schema[] = [];
    if (trues.length === 2) schemas.push({ type: 'boolean' });
    else for (const part of trues) schemas.push(this.schema(part, depth));
    for (const part of rest) schemas.push(this.schema(part, depth));
    if (schemas.length === 1) return schemas[0];
    if (
      schemas.every(
        (schema) => 'const' in schema && Object.keys(schema).length === 1,
      )
    ) {
      return { enum: schemas.map((schema) => schema.const) };
    }
    return { anyOf: schemas };
  }

  #object(type: ts.Type, depth: number): Schema {
    const checker = this.#checker;
    if (checker.isTupleType(type)) {
      const target = (type as ts.TupleTypeReference).target;
      const elements = checker.getTypeArguments(type as ts.TypeReference);
      const fixed = target.elementFlags.filter(
        (flag) => !(flag & ts.ElementFlags.Variable),
      ).length;
      const required = target.elementFlags.filter(
        (flag) => flag & ts.ElementFlags.Required,
      ).length;
      const prefixItems = elements
        .slice(0, fixed)
        .map((element) => this.schema(element, depth));
      const schema: Schema = { type: 'array', prefixItems, minItems: required };
      if (target.hasRestElement) {
        schema.items = this.schema(
          elements[fixed] ?? checker.getAnyType(),
          depth,
        );
      } else {
        schema.items = false;
        schema.maxItems = fixed;
      }
      return schema;
    }
    if (
      checker.isArrayType(type) ||
      (checker.isArrayLikeType(type) && isArrayish(type))
    ) {
      const [element] = checker.getTypeArguments(type as ts.TypeReference);
      return {
        type: 'array',
        items: element ? this.schema(element, depth) : {},
      };
    }
    const symbolName = type.getSymbol()?.name;
    if (symbolName === 'Date') return { type: 'string' };
    if (
      symbolName &&
      /^(Uint8Array|Buffer|ArrayBuffer|Uint8ClampedArray)$/.test(symbolName)
    ) {
      return { not: {}, description: BYTES_WORDS };
    }
    if (symbolName === 'Map' || symbolName === 'Set') return { type: 'object' };

    const schema: Schema = { type: 'object', properties: {} };
    const required: string[] = [];
    for (const property of checker.getPropertiesOfType(type)) {
      const declaration =
        property.valueDeclaration ?? property.declarations?.[0];
      const at = declaration ?? property.declarations?.[0];
      // A property a mapped type makes has no declaration of its own: where
      // asked, its type is the symbol's, as the mapping gave it.
      const propertyType =
        this.#mapped && !property.valueDeclaration
          ? checker.getTypeOfSymbol(property)
          : at
            ? checker.getTypeOfSymbolAtLocation(property, at)
            : checker.getAnyType();
      // Functions never cross the wire; JSON drops them.
      if (
        propertyType.getCallSignatures().length > 0 &&
        checker.getPropertiesOfType(propertyType).length === 0
      ) {
        continue;
      }
      schema.properties![property.name] = this.schema(propertyType, depth);
      const optional =
        (property.flags & ts.SymbolFlags.Optional) !== 0 ||
        this.optional(propertyType);
      if (!optional) required.push(property.name);
    }
    if (required.length > 0) schema.required = required;
    const index =
      checker.getIndexTypeOfType(type, ts.IndexKind.String) ??
      checker.getIndexTypeOfType(type, ts.IndexKind.Number);
    if (index) schema.additionalProperties = this.schema(index, depth);
    // Fields named by a pattern, such as `tools.${string}`, where asked:
    // any other name may hold what any of the patterns' fields hold.
    if (!index && this.#mapped) {
      const patterned = checker
        .getIndexInfosOfType(type)
        .filter((info) => info.keyType.flags & ts.TypeFlags.TemplateLiteral)
        .map((info) => this.schema(info.type, depth));
      if (patterned.length === 1) schema.additionalProperties = patterned[0];
      if (patterned.length > 1) {
        schema.additionalProperties = { anyOf: patterned };
      }
    }
    if (Object.keys(schema.properties!).length === 0) delete schema.properties;
    return schema;
  }
}

const isArrayish = (type: ts.Type) => {
  const name = type.getSymbol()?.name;
  return name === 'Array' || name === 'ReadonlyArray';
};

// --- The schema --------------------------------------------------------------

/** An object of these fields, each optional, and no others. */
const fieldsOnly = (names: readonly string[]): Schema => ({
  type: 'object',
  properties: Object.fromEntries(names.map((name) => [name, {}])),
  additionalProperties: false,
});

/** Whether a schema is of an object, as params on the wire must be. */
const isObjectSchema = (
  schema: Schema,
  defs: Record<string, Schema>,
): boolean => {
  const target = schema.$ref
    ? defs[schema.$ref.replace(/^#\/\$defs\//, '')]
    : schema;
  return target?.type === 'object';
};

/** The program the schema is read from: the project's own settings. */
export function apiProgram(root: string, extra: string[] = []): ts.Program {
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(root, 'tsconfig.json'),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
  );
  if (!config) throw new Error('tsconfig.json could not be read.');
  const roots = [
    path.join(root, 'src/compose.ts'),
    // The core's own process: its methods (core.*) and what it tells the
    // app as a notification is clicked.
    path.join(root, 'src/main.ts'),
    path.join(root, 'src/methods/launcher.ts'),
    path.join(root, 'shared/core/launcherApi.ts'),
    path.join(root, 'shared/core/wire.ts'),
    path.join(root, 'shared/core/topics.ts'),
    path.join(root, 'shared/core/errors.ts'),
    path.join(root, 'src/transport/handshake.ts'),
    ...extra,
  ];
  return ts.createProgram(roots, { ...config.options, noEmit: true });
}

/** A type named in a file of ours, by its export name. */
const exported = (
  program: ts.Program,
  root: string,
  file: string,
  name: string,
): ts.Type => {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(path.join(root, file));
  const module = source && checker.getSymbolAtLocation(source);
  const symbol =
    module &&
    checker.getExportsOfModule(module).find((each) => each.name === name);
  if (!symbol) throw new Error(`${file} exports no ${name}.`);
  const target =
    symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  return checker.getDeclaredTypeOfSymbol(target);
};

/** The name of a method's params as WIRE_PARAMS gives them, as
 *  `ToolsRunParams` for tools.run. */
const wireTypeName = (method: string) =>
  `${method
    .split('.')
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join('')}Params`;

/** The file that gives the types of WIRE_PARAMS, beside the methods. */
const WIRE_FILE = 'src/__wire_params__.ts';

const wireSource = () =>
  [
    "import type { GrantDraft } from '../shared/core/grants';",
    "import type { FileRef } from './methods/tools';",
    "import type { PlayRef } from './methods/media';",
    "import type { SignatureKind } from '../shared/pdf/signatures';",
    ...Object.entries(WIRE_PARAMS).map(
      ([name, text]) => `export type ${wireTypeName(name)} = ${text};`,
    ),
  ].join('\n');

/**
 * Reads the schema from the project at `root`. Throws when the code can't be
 * described: a method whose name or scope isn't written where it is made, a
 * method made twice, or a topic with no payload anywhere.
 */
export function apiSchema(root: string): ApiSchema {
  const wireFile = path.join(root, WIRE_FILE);
  const host = ts.sys;
  const original = { readFile: host.readFile, fileExists: host.fileExists };
  // The wire types of WIRE_PARAMS are read as a file of their own beside the
  // methods, never written to disk.
  const program = (() => {
    host.readFile = (file, encoding) =>
      file === wireFile ? wireSource() : original.readFile(file, encoding);
    host.fileExists = (file) => file === wireFile || original.fileExists(file);
    try {
      return apiProgram(root, [wireFile]);
    } finally {
      host.readFile = original.readFile;
      host.fileExists = original.fileExists;
    }
  })();
  const checker = program.getTypeChecker();
  const convert = new Converter(checker);
  const typeOf = (file: string, name: string) =>
    convert.schema(exported(program, root, file, name));

  const methods: Record<string, MethodSchema> = {};
  const wireNames = Object.keys(WIRE_PARAMS);
  for (const method of findMethods(program, root).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    const entry: MethodSchema = { scope: method.scope } as MethodSchema;
    const wire = wireNames.indexOf(method.name);
    if (wire >= 0) {
      entry.params = typeOf(WIRE_FILE, wireTypeName(method.name));
    } else if (method.fields) {
      if (method.fields.length > 0) entry.params = fieldsOnly(method.fields);
    } else if (method.params) {
      entry.params = convert.schema(method.params);
      if (!isObjectSchema(entry.params, convert.defs)) {
        throw new Error(
          `${method.where}: ${method.name}'s check gives something a client can't send; say what is sent in WIRE_PARAMS.`,
        );
      }
    }
    entry.result = convert.schema(method.result);
    methods[method.name] = entry;
  }
  for (const name of wireNames) {
    if (!methods[name])
      throw new Error(`WIRE_PARAMS names ${name}, which no method is.`);
  }

  const emits = findEmits(program, root);
  const launcherTopics = exported(
    program,
    root,
    'shared/core/launcherApi.ts',
    'LauncherTopics',
  );
  const topics: Record<string, TopicSchema> = {};
  for (const topic of [...topicNames].sort()) {
    const rule = topicRules[topic];
    let data: Schema;
    const fromLauncher = checker.getPropertyOfType(launcherTopics, topic);
    if (fromLauncher) {
      data = convert.schema(checker.getTypeOfSymbol(fromLauncher));
    } else {
      const types = emits.get(topic);
      if (!types) throw new Error(`Nothing in the core says ${topic}.`);
      const schemas = types.map((type) => convert.schema(type));
      const unique = [
        ...new Map(schemas.map((s) => [JSON.stringify(s), s])).values(),
      ];
      data = unique.length === 1 ? unique[0] : { anyOf: unique };
    }
    topics[topic] = { scope: rule.scope, kind: rule.kind, data };
  }
  topics[LAGGED_TOPIC] = {
    kind: 'notice',
    data: typeOf('shared/core/topics.ts', 'LaggedData'),
  };

  const topicName: Schema = { enum: [...topicNames].sort() };
  const following: Schema = {
    type: 'object',
    properties: { topics: { type: 'array', items: topicName, minItems: 1 } },
    required: ['topics'],
  };
  const followed: Schema = {
    type: 'object',
    properties: { topics: { type: 'array', items: topicName } },
    required: ['topics'],
  };

  const schema: ApiSchema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/vkhq/offlane-core/core-api.schema.json',
    title: "Offlane's core API",
    description:
      'Every method, topic and message of the socket protocol, generated from the code. Messages are JSON-RPC 2.0 without batches; a client says hello before anything else.',
    version,
    protocol: { lowest: PROTOCOL.lowest, highest: PROTOCOL.highest },
    framing: {
      header:
        '4-byte big-endian length of the body, then 1 byte of kind: 0 JSON (UTF-8), 1 binary.',
      jsonMaxBytes: 1024 * 1024,
      binaryMaxBytes: 16 * 1024 * 1024,
      binary:
        'A binary frame follows, at once, only the response whose result says { binary: true }. A client never sends one.',
    },
    errors: { ...errorCodes },
    scopes: [...scopes],
    connection: {
      challenge: typeOf('src/transport/handshake.ts', 'Challenge'),
      hello: {
        params: typeOf('src/transport/handshake.ts', 'Hello'),
        result: typeOf('src/transport/handshake.ts', 'Welcome'),
      },
      subscribe: { params: following, result: followed },
      unsubscribe: { params: following, result: followed },
      cancel: {
        params: {
          type: 'object',
          properties: { id: { type: 'integer' } },
          required: ['id'],
        },
      },
      event: {
        params: {
          type: 'object',
          properties: {
            topic: { enum: Object.keys(topics).sort() },
            data: {},
          },
          required: ['topic', 'data'],
        },
      },
      clients: clientsSchema(),
      development: {
        variable: DEV_SECRET_ENV,
        file: DEV_SECRET_FILE,
        description: `A core run from a checkout (build "development") asks no proof: every client proves itself with the development secret instead, 32 bytes sent as 64 lowercase hex digits in hello.dev. Where the runtime it runs on is signed by a team, it still turns away a peer it can tell is one of Offlane's other programs; the launcher's test server never reads a signature at all, so the secret is its only check on any Mac. The core takes it from ${DEV_SECRET_ENV} when it is started with one, or else makes one; either way it writes the 32 bytes to ${DEV_SECRET_FILE} in the socket's folder, readable by the person alone, and removes it when it stops. A development client, such as a launcher, takes the same from ${DEV_SECRET_ENV} or reads that file. A packaged core never reads or takes it.`,
      },
      launcherSecret: {
        service: LAUNCHER_SECRET_SERVICE,
        account: LAUNCHER_SECRET_ACCOUNT,
        keychain: 'login',
        launcher: LAUNCHER_IN_APP,
        description: `A packaged launcher answers the challenge with its own secret, never the app's: hello.proof is HMAC-SHA256 under it of the nonce's 32 bytes then the connection id's UTF-8 bytes, as 64 lowercase hex digits. The secret is 32 bytes, made by a packaged core the first time it runs and kept in one generic-password item of the person's login keychain (the file-based keychain: no access group, no kSecUseDataProtectionKeychain), with service ${LAUNCHER_SECRET_SERVICE} and account ${LAUNCHER_SECRET_ACCOUNT}. Its access list trusts the core and the launcher at ${LAUNCHER_IN_APP} inside Offlane.app, by designated requirement, so both read it without the person being asked and keep doing so across updates signed the same way; the core trusts the launcher only once its code passes the launcher's requirement. The launcher reads it with kSecUseAuthenticationUI set to kSecUseAuthenticationUIFail, so a refusal is an error and never a dialog; it never makes, changes or removes it. Where the launcher isn't in the app, the item trusts the core alone, and it is made again for both once an update brings the launcher. Erasing Offlane's data replaces it with a new one, so a launcher whose proof is refused reads it again before it tries again. A core run from a checkout never makes or reads it.`,
      },
      shortcutsSecret: {
        service: SHORTCUTS_SECRET_SERVICE,
        account: SHORTCUTS_SECRET_ACCOUNT,
        keychain: 'login',
        extension: SHORTCUTS_IN_APP,
        description: `Offlane's extension for Shortcuts answers the challenge as the launcher does, with a secret of its own, never the app's or the launcher's. It is kept the same way: 32 bytes made by a packaged core the first time it runs, in one generic-password item of the person's login keychain with service ${SHORTCUTS_SECRET_SERVICE} and account ${SHORTCUTS_SECRET_ACCOUNT}, whose access list trusts the core and the extension at ${SHORTCUTS_IN_APP} inside Offlane.app by designated requirement (the app's identifier with .shortcuts after it). The extension reads it without a dialog and never makes, changes or removes it. Erasing Offlane's data replaces it. Let in, it holds only the shortcuts scope and the tool list: files are handed over as bytes with shortcuts.give and shortcuts.write, a run is started with shortcuts.runRecipe, shortcuts.runTool or shortcuts.getText, followed with shortcuts.wait until it has ended, its results read with shortcuts.read, and the task ended with shortcuts.end.`,
      },
    },
    methods,
    topics,
    examples: {
      launcher: {
        description:
          "A launcher's session with the launcher's test server (the package's launcher-test-server), recorded from the socket in the order sent: the challenge and hello with the development secret (shown as zeros), following the launcher's topics, attaching as its screen, searching, running a command, a form filled in and sent, a timer started, a dialog answered as cancelled and copied text kept. Every message fits this schema.",
        messages: launcherMessages(root),
      },
    },
    $defs: {},
  };
  // Every error a call can answer with, kept among the types by its name.
  if (
    !typeOf('shared/core/errors.ts', 'CoreError').$ref?.endsWith('/CoreError')
  ) {
    throw new Error('CoreError must be a named type.');
  }
  schema.$defs = Object.fromEntries(
    Object.entries(convert.defs).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  for (const [name, fields] of Object.entries(COUNTS.types)) {
    countsIn(schema.$defs[name], fields, name);
  }
  const referred = (given: Schema | undefined) =>
    given?.$ref ? schema.$defs[given.$ref.replace(/^#\/\$defs\//, '')] : given;
  for (const [name, fields] of Object.entries(COUNTS.params)) {
    countsIn(referred(methods[name]?.params), fields, `${name}'s params`);
  }
  for (const [name, [at, description]] of Object.entries(BASE64)) {
    const fields = at.split('.');
    const last = fields.pop()!;
    let object = referred(methods[name]?.params);
    for (const field of fields) object = referred(object?.properties?.[field]);
    if (object?.properties?.[last]?.type !== 'string') {
      throw new Error(`${name}'s params have no text ${at} to call base64.`);
    }
    object.properties[last] = { type: 'string', description };
  }
  return schema;
}

// --- Checking against it -----------------------------------------------------

/** What is wrong with `value` as `schema` describes it; none when it fits. */
export function validate(
  root: ApiSchema,
  schema: Schema | undefined,
  value: unknown,
  at = '',
): string[] {
  if (!schema) return [];
  const problems: string[] = [];
  const wrong = (what: string) => problems.push(`${at || 'value'}: ${what}`);
  if (schema.$ref) {
    const name = schema.$ref.replace(/^#\/\$defs\//, '');
    const target = root.$defs[name];
    if (!target) return [`${at}: no such type ${name}`];
    return validate(root, target, value, at);
  }
  if (schema.not) {
    if (validate(root, schema.not, value, at).length === 0)
      wrong('not allowed');
  }
  if ('const' in schema && !sameJson(value, schema.const)) {
    wrong(`must be ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum && !schema.enum.some((each) => sameJson(each, value))) {
    wrong(`must be one of ${JSON.stringify(schema.enum)}`);
  }
  if (schema.anyOf) {
    const fits = schema.anyOf.some(
      (each) => validate(root, each, value, at).length === 0,
    );
    if (!fits) wrong('fits none of the choices');
  }
  if (schema.type) {
    const kind = jsonType(value);
    const ok =
      kind === schema.type ||
      (schema.type === 'number' && kind === 'integer') ||
      (schema.type === 'integer' && kind === 'integer');
    if (!ok) {
      wrong(`must be ${schema.type}, not ${kind}`);
      return problems;
    }
  }
  if (
    schema.minimum !== undefined &&
    typeof value === 'number' &&
    value < schema.minimum
  ) {
    wrong(`must be at least ${schema.minimum}`);
  }
  if (isObject(value)) {
    const properties = schema.properties ?? {};
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(value, name)) wrong(`needs ${name}`);
    }
    for (const [name, item] of Object.entries(value)) {
      const known = properties[name];
      if (known) {
        problems.push(...validate(root, known, item, `${at}.${name}`));
      } else if (schema.additionalProperties === false) {
        wrong(`has no ${name}`);
      } else if (typeof schema.additionalProperties === 'object') {
        problems.push(
          ...validate(root, schema.additionalProperties, item, `${at}.${name}`),
        );
      }
    }
    if (
      schema.maxProperties !== undefined &&
      Object.keys(value).length > schema.maxProperties
    ) {
      wrong('has too many fields');
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      wrong('is too short');
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      wrong('is too long');
    }
    const prefix = schema.prefixItems ?? [];
    value.forEach((item, index) => {
      const each = index < prefix.length ? prefix[index] : schema.items;
      if (each === false) wrong(`has no item ${index}`);
      else problems.push(...validate(root, each, item, `${at}[${index}]`));
    });
  }
  return problems;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const jsonType = (value: unknown) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? 'integer' : 'number';
  }
  return typeof value;
};

const sameJson = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** What a client knows while it reads: the method of each call it made. */
export type Conversation = { calls: Map<number, string> };

export const conversation = (): Conversation => ({ calls: new Map() });

const NO_PARAMS: Schema = { type: 'object', maxProperties: 0 };

/**
 * What is wrong with one message, as the schema describes it, in either
 * direction. Requests are remembered in `seen`, so each response is held to
 * the result of the method it answers.
 */
export function messageProblems(
  schema: ApiSchema,
  from: 'client' | 'core',
  message: unknown,
  seen: Conversation,
): string[] {
  if (!isObject(message) || message.jsonrpc !== '2.0') {
    return ['not a JSON-RPC 2.0 message'];
  }
  const { id, method, params } = message;
  const paramsOf = (wanted: Schema | undefined, name: string) =>
    params === undefined
      ? wanted && wanted !== NO_PARAMS
        ? validate(schema, wanted, {}, name).length === 0
          ? []
          : [`${name}: needs params`]
        : []
      : validate(schema, wanted ?? NO_PARAMS, params, name);

  if (typeof method === 'string') {
    if (from === 'client') {
      if (id === undefined) {
        if (method === 'cancel')
          return paramsOf(schema.connection.cancel.params, method);
        return [`${method}: a client sends no such notification`];
      }
      if (typeof id !== 'number' || !Number.isSafeInteger(id))
        return ['bad id'];
      seen.calls.set(id, method);
      if (
        method === 'hello' ||
        method === 'subscribe' ||
        method === 'unsubscribe'
      ) {
        return paramsOf(schema.connection[method].params, method);
      }
      const known = schema.methods[method];
      // A method the core doesn't have is answered with -32601; asking is
      // allowed, so nothing more is known of it here.
      return known ? paramsOf(known.params, method) : [];
    }
    if (id !== undefined) return ['the core makes no calls'];
    if (method === 'challenge') {
      return validate(schema, schema.connection.challenge, params, 'challenge');
    }
    if (method === 'event') {
      const problems = validate(
        schema,
        schema.connection.event.params,
        params,
        'event',
      );
      if (problems.length > 0) return problems;
      const { topic, data } = params as { topic: string; data: unknown };
      return validate(
        schema,
        schema.topics[topic].data,
        data,
        `event ${topic}`,
      );
    }
    return [`${method}: the core sends no such notification`];
  }
  if (from !== 'core') return ['a client answers nothing'];
  if (typeof id !== 'number') return ['an answer needs its id'];
  const called = seen.calls.get(id);
  seen.calls.delete(id);
  if (called === undefined)
    return [`an answer to ${id}, which was never asked`];
  if (Object.hasOwn(message, 'error')) {
    return validate(
      schema,
      schema.$defs.CoreError,
      message.error,
      `${called} error`,
    );
  }
  const result = message.result;
  if (
    called === 'hello' ||
    called === 'subscribe' ||
    called === 'unsubscribe'
  ) {
    return validate(schema, schema.connection[called].result, result, called);
  }
  const known = schema.methods[called];
  if (!known) return [`${called}: answered, but the schema has no such method`];
  return validate(schema, known.result, result, called);
}

// --- Writing it --------------------------------------------------------------

/** Writes the schema of the project at `root` into `dist`. */
export async function writeApiSchema(
  root: string,
  dist: string,
): Promise<string> {
  const schema = apiSchema(root);
  await mkdir(dist, { recursive: true });
  const file = path.join(dist, SCHEMA_FILE);
  await writeFile(file, `${JSON.stringify(schema, null, 2)}\n`);
  return file;
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  writeApiSchema(root, path.join(root, 'dist')).then(
    (file) => console.log(`Wrote ${path.relative(root, file)}.`),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
