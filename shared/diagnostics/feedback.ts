// SPDX-License-Identifier: GPL-3.0-or-later
// Feedback: what the form may hold, and the email it becomes. Nothing is
// sent by Offlane: the person's own email app opens with the message
// written, and they send it or don't. Pure: no Electron, Node or React.
import { brand } from '../brand';

/** The longest message: an email app is handed it in a link. */
export const FEEDBACK_LONGEST = 5000;
const EMAIL_LONGEST = 254;

/** What the form sends. */
export interface Feedback {
  text: string;
  /** Where to write back, if the person gave one. */
  email: string | null;
  /** Whether a diagnostics file is made to go with it. */
  diagnostics: boolean;
}

/** What is wrong with a form, in words for the form to show. */
export class FeedbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedbackError';
  }
}

const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;.]{2,}$/;

/** `{ text, email?, diagnostics? }` and nothing else, or a refusal that
 *  says what to change. */
export function feedbackParams(raw: unknown): Feedback {
  const proto =
    typeof raw === 'object' && raw !== null
      ? Object.getPrototypeOf(raw)
      : undefined;
  if (proto !== Object.prototype && proto !== null) {
    throw new FeedbackError('Invalid request.');
  }
  const {
    text,
    email = null,
    diagnostics = false,
    ...rest
  } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof diagnostics !== 'boolean') {
    throw new FeedbackError('Invalid request.');
  }
  if (typeof text !== 'string' || text.trim() === '') {
    throw new FeedbackError('Write a few words first.');
  }
  if (text.length > FEEDBACK_LONGEST) {
    throw new FeedbackError(
      'That’s too long to send by email. Shorten it to 5,000 characters.',
    );
  }
  const address = typeof email === 'string' ? email.trim() : email;
  if (address === null || address === '') {
    return { text: text.trim(), email: null, diagnostics };
  }
  if (
    typeof address !== 'string' ||
    address.length > EMAIL_LONGEST ||
    !EMAIL.test(address)
  ) {
    throw new FeedbackError('That email address doesn’t look right.');
  }
  return { text: text.trim(), email: address, diagnostics };
}

/** What the email is about. */
export const FEEDBACK_SUBJECT = `${brand.productName} Feedback`;

/** The email's words: the person's, where to write back, what Offlane and
 *  the Mac are, and which file to attach, since a link can't attach one. */
export function feedbackBody(
  feedback: Pick<Feedback, 'text' | 'email'>,
  versions: string,
  attach: string | null,
): string {
  return [
    feedback.text,
    '',
    ...(feedback.email ? [`Reply to: ${feedback.email}`] : []),
    versions,
    ...(attach
      ? [`Please attach “${attach}”, which Finder is showing now.`]
      : []),
  ].join('\n');
}

/** The link that opens the email, written, in the person's email app. */
export function feedbackLink(body: string): string {
  // An email's lines end in CR LF, in a link too.
  const encoded = encodeURIComponent(body.replace(/\r?\n/g, '\r\n'));
  return `mailto:${brand.supportEmail}?subject=${encodeURIComponent(FEEDBACK_SUBJECT)}&body=${encoded}`;
}
