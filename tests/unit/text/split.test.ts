// A document's text in parts: words to work on, and what is kept around
// them. Every split must join back to exactly what it was given.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { decodeDocument } from '../../../shared/text/detect';
import {
  type TextPart,
  joinParts,
  paragraphs,
  protectedSpans,
  splitCues,
  splitMarkdown,
  splitPlain,
  splitText,
} from '../../../shared/text/split';
import {
  cueCases,
  cues,
  longText,
  markdownParts,
  md,
  srt,
  vtt,
} from '../../fixtures/texts';

/** The words of `parts`, in order. */
const wordsOf = (parts: TextPart[]) =>
  parts.filter((part) => part.kind === 'text').map((part) => part.text);

/** What every split promises: it joins back to its text, no text part is
 *  empty or has white space around it, and no two parts of a kind touch. */
function assertWellMade(parts: TextPart[], text: string) {
  assert.equal(joinParts(parts), text);
  parts.forEach((part, i) => {
    assert.ok(part.text.length > 0, `part ${i} is empty`);
    if (part.kind === 'text') assert.equal(part.text, part.text.trim());
    if (i > 0) assert.notEqual(part.kind, parts[i - 1].kind);
  });
}

describe('plain text', () => {
  test('paragraphs between blank lines, their own lines kept within', () => {
    const text = '\n  First line\nsecond line.  \n\n\n\tNext one.\n \nLast';
    const parts = splitPlain(text);
    assertWellMade(parts, text);
    assert.deepEqual(wordsOf(parts), [
      'First line\nsecond line.',
      'Next one.',
      'Last',
    ]);
  });

  test('a long text has as many paragraphs as it was written with', () => {
    const text = longText(600);
    assertWellMade(splitPlain(text), text);
    // Sixty words to a paragraph of five sentences of twelve.
    assert.equal(paragraphs(text).length, 10);
  });

  test('empty and blank text have no words', () => {
    assert.deepEqual(splitPlain(''), []);
    assert.deepEqual(splitPlain('\n \n'), [{ kind: 'keep', text: '\n \n' }]);
    assert.deepEqual(paragraphs('  \n'), []);
  });
});

describe('subtitles', () => {
  for (const [name, text] of [
    ['SRT', srt()],
    ['VTT', vtt()],
  ] as const) {
    test(`${name}: each cue’s words, and nothing of its times`, () => {
      const parts = splitCues(text);
      assertWellMade(parts, text);
      const words = wordsOf(parts);
      assert.equal(words.length, cues.length);
      // VTT writes its entities; none of these cues has one.
      assert.deepEqual(
        words,
        cues.map((cue) => cue.text),
      );
      for (const part of parts) {
        if (part.kind === 'text') assert.doesNotMatch(part.text, /-->/);
      }
    });
  }

  test('a VTT file’s header, notes, styles and identifiers are kept', () => {
    const text = [
      'WEBVTT - Trip',
      'Kind: captions',
      '',
      'NOTE This is not a cue',
      'nor is this',
      '',
      'STYLE',
      '::cue { color: yellow }',
      '',
      'intro',
      '00:00.500 --> 00:01.500 align:start',
      '<v Ana>Hello <i>there</i>',
      'and welcome',
      '',
      '00:02.000 --> 00:03.000',
      '',
      'not a cue at all',
      '',
    ].join('\n');
    const parts = splitCues(text);
    assertWellMade(parts, text);
    assert.deepEqual(wordsOf(parts), [
      '<v Ana>Hello <i>there</i>\nand welcome',
    ]);
  });

  test('Windows line endings, made plain as a file is read, split the same', () => {
    const windows = Buffer.from(srt([cueCases.accents]).replace(/\n/g, '\r\n'));
    const text = decodeDocument(windows)!.text;
    assert.deepEqual(wordsOf(splitCues(text)), [cueCases.accents.text]);
  });
});

describe('Markdown', () => {
  test('the fixture: words without markup, code and link targets kept', () => {
    const text = md();
    const parts = splitMarkdown(text);
    assertWellMade(parts, text);
    const p = markdownParts;
    assert.deepEqual(wordsOf(parts), [
      p.title,
      `Read **this** first, then *that*, and see [${p.linkText}](${p.linkUrl}).`,
      p.heading,
      ...p.items,
      ...p.steps,
      'Use `npm ci` before anything else.',
      p.quote,
    ]);
    const kept = parts
      .filter((part) => part.kind === 'keep')
      .map((part) => part.text)
      .join('');
    assert.match(kept, /^# /m);
    assert.match(kept, /^## /m);
    assert.match(kept, /^- /m);
    assert.match(kept, /^2\. /m);
    assert.match(kept, /^> /m);
    assert.ok(kept.includes(`\`\`\`js\n${p.code}\n\`\`\``));
  });

  test('front matter, rules, link definitions and HTML are kept', () => {
    const text = [
      '---',
      'title: Notes',
      '---',
      'Intro words.',
      '',
      '***',
      '',
      '[home]: https://example.com "Home"',
      '',
      '<div class="x">',
      'Inside HTML',
      '</div>',
      '',
      '<!-- a comment',
      'over lines -->',
      'After.',
      '',
    ].join('\n');
    const parts = splitMarkdown(text);
    assertWellMade(parts, text);
    assert.deepEqual(wordsOf(parts), ['Intro words.', 'After.']);
  });

  test('a heading’s closing hashes, and the line under one, are kept', () => {
    const text = '## Packing list ##\n\nTitle here\n==========\n\nSub\n---\n';
    const parts = splitMarkdown(text);
    assertWellMade(parts, text);
    assert.deepEqual(wordsOf(parts), ['Packing list', 'Title here', 'Sub']);
  });

  test('a paragraph over several lines is one part', () => {
    const text =
      'One sentence that\ngoes on to here.\n\n- item that\n  carries on\n- next\n';
    const parts = splitMarkdown(text);
    assertWellMade(parts, text);
    assert.deepEqual(wordsOf(parts), [
      'One sentence that\ngoes on to here.',
      'item that\n  carries on',
      'next',
    ]);
  });

  test('task boxes, nested lists and quotes keep their markup', () => {
    const text =
      '- [ ] Buy milk\n  - [x] Find shop\n> > Quoted twice\n1) First\n';
    const parts = splitMarkdown(text);
    assertWellMade(parts, text);
    assert.deepEqual(wordsOf(parts), [
      'Buy milk',
      'Find shop',
      'Quoted twice',
      'First',
    ]);
  });

  test('indented code after a blank line is kept, but not in a list', () => {
    const text =
      'Text.\n\n    let a = 1;\n    let b = 2;\n\nMore.\n\n- item\n\n    more of the item\n';
    const parts = splitMarkdown(text);
    assertWellMade(parts, text);
    assert.deepEqual(wordsOf(parts), [
      'Text.',
      'More.',
      'item',
      'more of the item',
    ]);
  });

  test('a fence left open keeps the rest as code', () => {
    const text = 'Before.\n\n~~~~\ncode\n~~~\nstill code\n';
    const parts = splitMarkdown(text);
    assertWellMade(parts, text);
    assert.deepEqual(wordsOf(parts), ['Before.']);
  });

  test('a table’s cells are words; its pipes and rule are kept', () => {
    const text =
      '| Item | Price |\n| :--- | ---: |\n| Tea \\| coffee | £2 |\n| Cake | £3 |\n\nAfter.\n';
    const parts = splitMarkdown(text);
    assertWellMade(parts, text);
    assert.deepEqual(wordsOf(parts), [
      'Item',
      'Price',
      'Tea \\| coffee',
      '£2',
      'Cake',
      '£3',
      'After.',
    ]);
  });

  test('a file with no line break at its end, and an empty one', () => {
    assert.deepEqual(splitMarkdown('# Title'), [
      { kind: 'keep', text: '# ' },
      { kind: 'text', text: 'Title' },
    ]);
    assert.deepEqual(splitMarkdown(''), []);
  });

  test('hostile input still joins back whole', () => {
    const texts = [
      '```\n',
      '<!--',
      '---\n',
      '|',
      '|\n|-|\n',
      '#\n##\n',
      '- \n> \n1. ',
      '[x]: \n',
      '\t\t\n    \n',
      '﻿# Title\r\n',
      `${'> '.repeat(500)}deep`,
      `${'['.repeat(300)}${']('.repeat(300)}`,
    ];
    for (const text of texts) assertWellMade(splitMarkdown(text), text);
  });
});

describe('what stays as it is within words', () => {
  const kept = (words: string) =>
    protectedSpans(words).map(({ start, end }) => words.slice(start, end));

  test('inline code, by its run of backticks', () => {
    assert.deepEqual(kept('Run `npm ci` and ``a ` b`` now'), [
      '`npm ci`',
      '``a ` b``',
    ]);
    assert.deepEqual(kept('An open ` tick'), []);
  });

  test('a link’s target and title, and a reference, but not its words', () => {
    assert.deepEqual(
      kept(
        'See [the timetable](https://example.com/t?a=(1) "Times") and [home][h].',
      ),
      ['](https://example.com/t?a=(1) "Times")', '][h]'],
    );
    assert.deepEqual(kept('![A cat](cat.png)'), ['](cat.png)']);
  });

  test('addresses, tags, entities and subtitle overrides', () => {
    assert.deepEqual(
      kept(
        'Mail <me@example.com>, see <https://a.b>, www.example.com/x. <b>Bold</b> &amp; {\\an8}top <00:01.500>sung',
      ),
      [
        '<me@example.com>',
        '<https://a.b>',
        'www.example.com/x',
        '<b>',
        '</b>',
        '&amp;',
        '{\\an8}',
        '<00:01.500>',
      ],
    );
    assert.deepEqual(kept('<v Ana>Hi <c.yellow>there</c>'), [
      '<v Ana>',
      '<c.yellow>',
      '</c>',
    ]);
  });

  test('a sum is words, not a tag', () => {
    assert.deepEqual(kept('If a < b and c > d, then 2<3'), []);
  });

  test('spans are in order and never overlap', () => {
    const words = '`a` [b](c) <d> &eacute; `f`';
    const spans = protectedSpans(words);
    spans.forEach((span, i) => {
      assert.ok(span.end > span.start);
      if (i > 0) assert.ok(span.start >= spans[i - 1].end);
    });
    assert.equal(spans.length, 5);
  });
});

describe('by kind', () => {
  test('each kind splits as its own', () => {
    assert.deepEqual(splitText('# A', 'markdown'), splitMarkdown('# A'));
    assert.deepEqual(splitText('# A', 'plain'), [
      { kind: 'text', text: '# A' },
    ]);
    assert.deepEqual(splitText(srt(), 'srt'), splitCues(srt()));
    assert.deepEqual(splitText(vtt(), 'vtt'), splitCues(vtt()));
  });
});
