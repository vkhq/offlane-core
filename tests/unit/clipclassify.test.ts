import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  classify,
  clipIdOf,
  clipItemId,
  isColour,
} from '../../shared/launcher/clipboard';

describe('classify', () => {
  test('a web link, alone, is a link', () => {
    assert.equal(classify('https://example.com/a?b=c'), 'link');
    assert.equal(classify('  http://example.com  '), 'link');
    assert.equal(classify('see https://example.com'), 'text');
    assert.equal(classify('ftp://example.com'), 'text');
    assert.equal(classify('example.com'), 'text');
  });

  test('a colour as CSS writes one is a colour', () => {
    for (const colour of [
      '#fff',
      '#FFFA',
      '#1e90ff',
      '#1e90ff80',
      'rgb(30, 144, 255)',
      'rgba(30,144,255,0.5)',
      'rgb(30 144 255 / 50%)',
      'rgb(10%, 20%, 30%)',
      'hsl(210, 100%, 56%)',
      'hsla(210deg 100% 56% / .5)',
      ' #abc ',
    ]) {
      assert.equal(classify(colour), 'colour', colour);
    }
  });

  test('what only looks like one is text', () => {
    for (const text of [
      '#ff',
      '#12345',
      '#ggg',
      'rgb(300, 0, 0)',
      'rgb(1, 2)',
      'hsl(210, 120%, 50%)',
      'rgb(1,2,3) and more',
      '#fff is white',
    ]) {
      assert.equal(classify(text), 'text', text);
      assert.equal(isColour(text), false, text);
    }
  });

  test('anything else is text', () => {
    assert.equal(classify('Hello there'), 'text');
    assert.equal(classify('line one\nline two'), 'text');
  });
});

describe('clip ids', () => {
  test('name a copy by its number only', () => {
    assert.equal(clipItemId(42), 'clip:42');
    assert.equal(clipIdOf('clip:42'), 42);
    for (const id of ['clip:0', 'clip:-1', 'clip:4a', 'clip:', 'clip:01', 7]) {
      assert.equal(clipIdOf(id), null, String(id));
    }
  });
});
