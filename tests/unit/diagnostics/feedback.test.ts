// SPDX-License-Identifier: GPL-3.0-or-later
// The feedback form: what it may hold, each refusal in words the form can
// show, and the email it becomes.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  feedbackBody,
  feedbackLink,
  feedbackParams,
  FEEDBACK_LONGEST,
} from '../../../shared/diagnostics/feedback';

describe('feedback', () => {
  test('takes text, and an email address and diagnostics if given', () => {
    assert.deepEqual(feedbackParams({ text: '  It froze.  ' }), {
      text: 'It froze.',
      email: null,
      diagnostics: false,
    });
    assert.deepEqual(
      feedbackParams({
        text: 'It froze.',
        email: ' sam@example.com ',
        diagnostics: true,
      }),
      { text: 'It froze.', email: 'sam@example.com', diagnostics: true },
    );
    // A form's empty field is no address.
    assert.equal(feedbackParams({ text: 'x', email: '' }).email, null);
    assert.equal(feedbackParams({ text: 'x', email: null }).email, null);
  });

  test('refuses what isn’t a form', () => {
    for (const raw of [
      undefined,
      null,
      'text',
      ['text'],
      new Map(),
      { text: 'x', more: 1 },
      { text: 'x', diagnostics: 'yes' },
    ]) {
      assert.throws(
        () => feedbackParams(raw),
        /^FeedbackError: Invalid request\.$/,
      );
    }
  });

  test('refuses an empty or overlong message, saying what to do', () => {
    for (const text of [undefined, 7, '', '   \n']) {
      assert.throws(
        () => feedbackParams({ text }),
        /Write a few words first\./,
      );
    }
    assert.throws(
      () => feedbackParams({ text: 'x'.repeat(FEEDBACK_LONGEST + 1) }),
      /Shorten it to 5,000 characters\./,
    );
    assert.equal(
      feedbackParams({ text: 'x'.repeat(FEEDBACK_LONGEST) }).text.length,
      FEEDBACK_LONGEST,
    );
  });

  test('refuses an address that isn’t one', () => {
    for (const email of [
      'sam',
      'sam@',
      '@example.com',
      'sam@example',
      'sam@exa mple.com',
      'sam@example.com, other@example.com',
      'sam@example.com\nBcc: other@example.com',
      `${'a'.repeat(250)}@example.com`,
      7,
      {},
    ]) {
      assert.throws(
        () => feedbackParams({ text: 'x', email }),
        /That email address doesn’t look right\./,
        String(email),
      );
    }
  });

  test('writes the email: the words, where to reply, versions, the file', () => {
    assert.equal(
      feedbackBody({ text: 'It froze.', email: null }, 'Offlane 2.1.0', null),
      'It froze.\n\nOfflane 2.1.0',
    );
    assert.equal(
      feedbackBody(
        { text: 'It froze.', email: 'sam@example.com' },
        'Offlane 2.1.0',
        'Offlane Diagnostics 2026-12-07 09.05.03.zip',
      ),
      [
        'It froze.',
        '',
        'Reply to: sam@example.com',
        'Offlane 2.1.0',
        'Please attach “Offlane Diagnostics 2026-12-07 09.05.03.zip”, which Finder is showing now.',
      ].join('\n'),
    );
  });

  test('makes a link nothing in the message can add to', () => {
    const link = feedbackLink('a&cc=x@example.com?b=c\nline two #1 100%');
    assert.equal(
      link,
      'mailto:offlaneapp@gmail.com?subject=Offlane%20Feedback&body=a%26cc%3Dx%40example.com%3Fb%3Dc%0D%0Aline%20two%20%231%20100%25',
    );
    const read = new URL(link);
    assert.deepEqual([...read.searchParams.keys()], ['subject', 'body']);
    assert.equal(
      read.searchParams.get('body'),
      'a&cc=x@example.com?b=c\r\nline two #1 100%',
    );
  });
});
