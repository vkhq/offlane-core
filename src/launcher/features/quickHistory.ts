// Puts a quick conversion in History: the session its tool's page would have
// saved, so that it opens there as if it had been run there. No Electron
// import, so unit tests can load it.
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';

import {
  type Options,
  type SettingValue,
  summarizeOptions,
  type ToolJob,
} from '../../../../shared/tools';
import type {
  FilePreview,
  SessionRecord,
  SessionStatus,
} from '../../../../shared/types';
import type { SessionStore } from '../../../storage/sessions';

export interface QuickHistoryDeps {
  sessions: Pick<
    SessionStore,
    'addFile' | 'get' | 'preview' | 'save' | 'setPreview'
  >;
  /** A file's picture and length. */
  preview: (file: string) => Promise<FilePreview>;
  /** A picture's shape, width over height, from its data: URL. */
  aspectOf: (picture: string) => number | null;
  /** History has changed: pages that show it ask again. */
  changed: () => void;
}

/** What was run. */
export interface QuickRecord {
  toolId: string;
  files: readonly string[];
  jobs: readonly ToolJob[];
  options: Options;
  values: Record<string, SettingValue>;
  /** What History says once it is done, in its page's words: "Muted
   *  video". */
  done: string;
  /** Its session's id, made where it is run; a new one if not given. */
  session?: string;
}

/** Saves it. Its runs' ends are noted as any session's are. */
export async function recordQuickRun(
  { toolId, files, jobs, options, values, done, session: given }: QuickRecord,
  { sessions, preview, aspectOf, changed }: QuickHistoryDeps,
): Promise<void> {
  const items = files.map((file) => {
    const name = path.basename(file);
    return sessions.addFile(file, { name, size: sizeOf(file), type: '' });
  });
  const [first] = items;
  if (!first) return;
  const id = given ?? randomUUID();
  const ids = jobs.map((job) => job.id);
  const session = {
    id,
    toolId,
    title:
      items.length > 1
        ? `${first.name} and ${items.length - 1} more`
        : first.name,
    summary: summarizeOptions(options, values).join(' · '),
    meta: {
      // Each as it stands: one may have ended already.
      jobs: Object.fromEntries(
        jobs.map(({ id: job, status }): [string, SessionStatus] => [
          job,
          status === 'queued' || status === 'running' || status === undefined
            ? 'running'
            : status,
        ]),
      ),
      doing: 'In progress',
      done,
    },
    // What the page keeps (see standardTool).
    state: JSON.stringify({
      items,
      values,
      attachments: {},
      link: '',
      notice: '',
      jobs: ids,
      steps: [],
      session: id,
    }),
  };
  sessions.save(session);
  changed();

  // Its picture takes a moment, so it follows.
  let made = sessions.preview(first.token);
  if (!made) {
    made = await preview(files[0]);
    sessions.setPreview(first.token, made);
  }
  // Removed from History meanwhile, or opened and saved by its page.
  const now: SessionRecord | null = sessions.get(id);
  if (!now || now.meta.thumbnail) return;
  const { thumbnail, duration } = made;
  if (!thumbnail && duration === null) return;
  const aspect = thumbnail ? aspectOf(thumbnail) : null;
  sessions.save({
    ...now,
    meta: {
      ...now.meta,
      ...(thumbnail && { thumbnail }),
      ...(duration !== null && { duration }),
      ...(aspect !== null && { aspect }),
    },
  });
  changed();
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}
