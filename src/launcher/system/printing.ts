// SPDX-License-Identifier: GPL-3.0-or-later
// Stuck Printer: the jobs waiting to print, and the printers that are
// paused. Its row reads nothing; once it is run, a list opens with them.
// The person's own jobs can be cancelled, one at a time or all at once,
// only by a press in the panel, asked twice, and the list is read again to
// see that they went. Someone else's are only shown. A paused printer's row
// opens Printers & Scanners, as resuming it needs an administrator.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  isJobId,
  type PrintJob,
  PRINTERS_SETTING,
  printerName,
  sizeText,
} from '../../../shared/system/printing';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';
import { type ListRead, type ListRow, note, type ReadList } from './readList';

export const PRINTING = card({
  id: 'printer',
  title: 'Stuck Printer',
  phrases: [
    'printer stuck',
    'stuck printer',
    'printer not working',
    'printer queue',
    'print queue',
    'print jobs',
    'printing stuck',
    'cancel printing',
    'cancel print job',
    'cancel print jobs',
    'clear print queue',
    'lpstat',
    'lpstat -o',
  ],
  program: { file: '/usr/bin/lpstat', args: ['-o'] },
  screen: 'list',
});

export interface PrintingDeps {
  /** The jobs waiting, and the printers paused. */
  read: () => Promise<{ jobs: PrintJob[]; paused: string[] }>;
  /** Cancels one job, by its id. No default: a test must give a fake. */
  cancel: (id: string) => Promise<void>;
  /** The person's own user name. */
  user: () => string;
  openSetting: (url: string) => Promise<RunResult>;
  list: Pick<ReadList, 'open' | 'refresh'>;
}

export const printingFeature = (deps: PrintingDeps): PhraseFeature => {
  /** Cancels jobs, and says how it went once they are read again. */
  const cancel = async (ids: string[]): Promise<RunResult> => {
    for (const id of ids) {
      if (!isJobId(id)) continue;
      try {
        await deps.cancel(id);
      } catch (error) {
        console.error('[launcher] A print job couldn’t be cancelled:', error);
      }
    }
    let left: string[] = ids;
    try {
      const now = await deps.read();
      left = ids.filter((id) => now.jobs.some((job) => job.id === id));
    } catch (error) {
      console.error('[launcher] The print queue couldn’t be read:', error);
    }
    await deps.list.refresh();
    if (left.length === 0) {
      return note(
        ids.length === 1 ? 'The job is cancelled' : 'Your jobs are cancelled',
      );
    }
    return note(
      left.length === 1
        ? 'A job couldn’t be cancelled. It may be printing already.'
        : `${left.length} jobs couldn’t be cancelled`,
      true,
    );
  };

  const read = async (): Promise<ListRead> => {
    const { jobs, paused } = await deps.read();
    const user = deps.user();
    const mine = jobs.filter((job) => job.user === user);
    const jobRow = (job: PrintJob): ListRow => {
      const own = job.user === user;
      const name = printerName(job.printer);
      return {
        title: `Job ${job.number} on ${name}`,
        subtitle: own ? sizeText(job.bytes) : 'Sent by someone else',
        ...(!own && { dimmed: 'Only its sender can cancel it' }),
        offers: own
          ? [
              {
                action: 'delete',
                title: 'Cancel Job',
                asks: `Press ↵ again to cancel job ${job.number} on ${name}`,
                danger: true,
                run: () => cancel([job.id]),
              },
            ]
          : [],
      };
    };
    return {
      sections: [
        {
          rows:
            mine.length > 1
              ? [
                  {
                    title: 'Cancel All My Jobs',
                    subtitle: `${mine.length} waiting`,
                    offers: [
                      {
                        action: 'delete',
                        title: 'Cancel All My Jobs',
                        asks: `Press ↵ again to cancel all ${mine.length} of your jobs`,
                        danger: true,
                        run: () => cancel(mine.map(({ id }) => id)),
                      },
                    ],
                  },
                ]
              : [],
        },
        { title: 'Waiting to Print', rows: jobs.map(jobRow) },
        {
          title: 'Paused',
          rows: paused.map((printer) => ({
            title: `${printerName(printer)} Is Paused`,
            subtitle:
              'Resuming it needs an administrator, in Printers & Scanners',
            offers: [
              {
                action: 'open',
                title: 'Open Printers & Scanners',
                run: () => deps.openSetting(PRINTERS_SETTING),
              },
            ],
          })),
        },
      ],
      empty: 'Nothing is waiting to print',
    };
  };

  return {
    rows: () => [
      {
        id: phraseItemId(PRINTING.id, 'list'),
        source: 'phrase',
        title: 'Stuck Printer',
        subtitle: 'What is waiting to print, to cancel',
        command: commandOf(PRINTING),
        actions: ['run'],
      },
    ],
    run: () =>
      deps.list.open(
        {
          title: 'Stuck Printer',
          label: 'Print Job',
          reading: 'Reading the print queue…',
          failed: 'The print queue couldn’t be read',
        },
        read,
      ),
  };
};
