import {
  type RenameCase,
  type RenameMode,
  type RenameSettings,
  type Where,
  type FormatKind,
  type RenameOrder,
  defineOptions,
  inList,
  number,
  select,
  shownWhen,
  text,
  toggle,
  type OptionValues,
} from '../../options';

// Every field is set in the rename list itself, above its rows, never in
// the options bar: the list shows what each one does as it is typed. The
// modes and their words are Finder's own Rename's. A mode's fields are only
// in the summary and History while that mode is chosen.

const MODES = ['Replace Text', 'Add Text', 'Format'];
const WHERE = ['After Name', 'Before Name'];
const FORMATS = [
  'Name and Index',
  'Name and Counter',
  'Name and Date',
  'Name and Date Taken',
  'Name and Camera',
  'Name and Lens',
];
const CASES = ['Unchanged', 'lowercase', 'UPPERCASE', 'Title Case'];
const ORDERS = [
  'As Added',
  'Name',
  'Date Created',
  'Date Modified',
  'Date Taken',
];

const inMode = <S extends Parameters<typeof inList>[0]>(
  setting: S,
  mode: string,
) => shownWhen(inList(setting), 'mode', [mode]);

export const options = defineOptions({
  mode: inList(select('Mode', MODES)),
  find: inMode(text('Find', '', 'Text to find'), 'Replace Text'),
  replaceWith: inMode(text('Replace With', '', 'New text'), 'Replace Text'),
  matchCase: inMode(toggle('Match Case'), 'Replace Text'),
  addText: inMode(text('Add', '', 'Text to add'), 'Add Text'),
  addWhere: inMode(select('Where', WHERE), 'Add Text'),
  format: inMode(select('Format', FORMATS), 'Format'),
  // Kept under the keys they had when they were the only fields, so what
  // was chosen then is still chosen.
  name: inMode(text('Custom Format', 'File', 'Name'), 'Format'),
  where: inMode(select('Where', WHERE), 'Format'),
  startAt: inMode(number('Start Numbers At', 1), 'Format'),
  // Left out of the summary when they change nothing.
  case: inList({
    ...select('Case', CASES),
    summary: (value) => (value === CASES[0] ? null : value),
  }),
  includeExtension: inList(toggle('Include Extension')),
  order: inList({
    ...select('Sort', ORDERS),
    summary: (value) => (value === ORDERS[0] ? null : `By ${value}`),
  }),
});

export type RenameValues = OptionValues<typeof options>;

const pick = <T>(choices: string[], kinds: T[], value: string): T =>
  kinds[Math.max(0, choices.indexOf(value))];

/** The settings the rename list and the job work names out with, from the
 *  option values as the page holds them or main checked them. */
export function renameSettings(values: RenameValues): RenameSettings {
  return {
    mode: pick<RenameMode>(MODES, ['replace', 'add', 'format'], values.mode),
    find: values.find,
    replaceWith: values.replaceWith,
    matchCase: values.matchCase,
    addText: values.addText,
    addWhere: pick<Where>(WHERE, ['after', 'before'], values.addWhere),
    format: pick<FormatKind>(
      FORMATS,
      ['index', 'counter', 'date', 'taken', 'camera', 'lens'],
      values.format,
    ),
    customFormat: values.name,
    formatWhere: pick<Where>(WHERE, ['after', 'before'], values.where),
    startAt: values.startAt,
    case: pick<RenameCase>(
      CASES,
      ['unchanged', 'lower', 'upper', 'title'],
      values.case,
    ),
    includeExtension: values.includeExtension,
  };
}

/** The order files are numbered in. */
export const renameOrder = (values: RenameValues): RenameOrder =>
  pick<RenameOrder>(
    ORDERS,
    ['added', 'name', 'created', 'modified', 'taken'],
    values.order,
  );
