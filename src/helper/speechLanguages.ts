// SPDX-License-Identifier: GPL-3.0-or-later
// Downloads a speech language from Apple, only when a person presses
// Download for it on a tool's page: the page names the language, and main
// checks it is one this Mac lists before anything is fetched. One download
// at a time: a second press for the same language waits on the first, and
// another language is refused until it is done, so a page can't start a
// download of every language at once. Once one ends, how this Mac stands
// is asked again, so pages see the language as there. No Electron import:
// tests drive it with fakes.
import type { LanguageStatus } from '../../shared/helper/protocol';
import { languageLabel } from '../../shared/helper/reasons';
import { isLanguageCode } from '../../shared/languages';

export class SpeechLanguages {
  private pending = new Map<string, Promise<LanguageStatus>>();

  constructor(
    private readonly deps: {
      /** The speech languages this Mac lists now; none while unknown. */
      languages: () => readonly string[];
      /** Has the engine fetch `language` from Apple. */
      install: (language: string) => Promise<LanguageStatus>;
      /** Told once a download has ended, however it ended. */
      ended: () => void;
    },
  ) {}

  /**
   * Downloads `language` (from a page: untrusted), answering with how it
   * stands after. Refused, before anything is fetched, unless it is one of
   * this Mac's own speech languages.
   */
  install(language: unknown): Promise<LanguageStatus> {
    const known = isLanguageCode(language)
      ? this.deps.languages().find((one) => one === language)
      : undefined;
    if (!known) {
      return Promise.reject(
        new Error('That language can’t be transcribed on this Mac.'),
      );
    }
    const already = this.pending.get(known);
    if (already) return already;
    if (this.pending.size > 0) {
      return Promise.reject(
        new Error(
          'Another language is downloading from Apple. Try again once it is done.',
        ),
      );
    }
    const download = this.deps
      .install(known)
      .then((status) => {
        if (status !== 'installed') throw new Error('not installed');
        return status;
      })
      .catch(() => {
        throw new Error(
          `${languageLabel(known)} speech couldn’t be downloaded from Apple. Check the connection, then try again.`,
        );
      })
      .finally(() => {
        this.pending.delete(known);
        try {
          this.deps.ended();
        } catch (error) {
          console.error('[helper] asking the Mac again failed:', error);
        }
      });
    this.pending.set(known, download);
    return download;
  }
}
