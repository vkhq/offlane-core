import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';

import {
  type PagePicture,
  appPageBase,
  pageUrl,
  pageWidths,
  plainPageBase,
  readPageUrl,
  setPageBase,
  widthFor,
} from '../../../shared/pdf/pageUrl';

const id = 'Ab3_-defGHIJklmn0123';
const picture: PagePicture = {
  id,
  page: 4,
  width: 320,
  version: 2,
  priority: 'visible',
};

afterEach(() => setPageBase(appPageBase));

describe('a page’s picture URL', () => {
  test('names the PDF, page, width, version and priority', () => {
    assert.equal(pageUrl(picture), `pdf://doc/${id}/4.jpg?w=320&v=2&p=visible`);
  });

  test('reads back as what made it, for every width and priority', () => {
    for (const width of pageWidths)
      for (const priority of ['visible', 'near', 'rest'] as const) {
        const asked = { ...picture, width, priority, page: 0, version: 0 };
        assert.deepEqual(readPageUrl(pageUrl(asked)), asked);
      }
  });

  test('can be served from a plain path, and read back from there only', () => {
    setPageBase(plainPageBase);
    const url = pageUrl(picture);
    assert.equal(url, `/pdf/doc/${id}/4.jpg?w=320&v=2&p=visible`);
    assert.deepEqual(readPageUrl(url, plainPageBase), picture);
    assert.equal(readPageUrl(url), null);
  });

  test('is never served from another site', () => {
    for (const base of [
      'https://example.com/',
      '//example.com/',
      '/pdf/doc',
      'pdf/doc/',
      '/../doc/',
      'javascript:',
      '',
    ])
      assert.throws(() => setPageBase(base), base);
    assert.equal(pageUrl(picture).startsWith(appPageBase), true);
  });
});

describe('reading a picture URL refuses', () => {
  const good = `pdf://doc/${id}/4.jpg?w=320&v=2&p=visible`;
  const refused = (url: string) => assert.equal(readPageUrl(url), null, url);

  test('a URL it reads when nothing is wrong', () => {
    assert.deepEqual(readPageUrl(good), picture);
  });

  test('ids that are too short, too long or have other characters', () => {
    refused(`pdf://doc/short/4.jpg?w=320&v=2&p=visible`);
    refused(`pdf://doc/${'a'.repeat(65)}/4.jpg?w=320&v=2&p=visible`);
    refused(`pdf://doc/${id}.x/4.jpg?w=320&v=2&p=visible`);
    refused(`pdf://doc/${id}%2F/4.jpg?w=320&v=2&p=visible`);
    refused(`pdf://doc/../${id}/4.jpg?w=320&v=2&p=visible`);
  });

  test('pages written any other way, or too far on', () => {
    for (const page of ['04', '-1', '+4', '4.0', '1e3', ' 4', '', '100000'])
      refused(`pdf://doc/${id}/${page}.jpg?w=320&v=2&p=visible`);
    refused(`pdf://doc/${id}/4.png?w=320&v=2&p=visible`);
    refused(`pdf://doc/${id}/4.jpg/x?w=320&v=2&p=visible`);
    refused(`pdf://doc/${id}/4.jpg`);
    assert.equal(
      readPageUrl(`pdf://doc/${id}/99999.jpg?w=320&v=2&p=visible`)?.page,
      99999,
    );
  });

  test('widths not in the list', () => {
    for (const width of ['300', '0', '3200', '320.0', '0320', 'big'])
      refused(`pdf://doc/${id}/4.jpg?w=${width}&v=2&p=visible`);
  });

  test('settings that are missing, repeated, unknown or malformed', () => {
    refused(`pdf://doc/${id}/4.jpg?w=320&v=2`);
    refused(`pdf://doc/${id}/4.jpg?w=320&v=2&p=visible&p=near`);
    refused(`pdf://doc/${id}/4.jpg?w=320&v=2&p=visible&x=1`);
    refused(`pdf://doc/${id}/4.jpg?w=320&v=2&q=visible`);
    refused(`pdf://doc/${id}/4.jpg?w=320&v=2&p=soon`);
    refused(`pdf://doc/${id}/4.jpg?w=320&v=-2&p=visible`);
    refused(`pdf://doc/${id}/4.jpg?w=320&v=1000000000&p=visible`);
    refused(`pdf://doc/${id}/4.jpg?w=320&v=2&p=visible=1`);
    refused(`pdf://doc/${id}/4.jpg?w=320&v=2&p=visible#x`);
    refused(`pdf://doc/${id}/4.jpg?w=320&v&p=visible`);
  });

  test('other schemes and hosts, and things that aren’t text', () => {
    refused(`https://doc/${id}/4.jpg?w=320&v=2&p=visible`);
    refused(`pdf://other/${id}/4.jpg?w=320&v=2&p=visible`);
    refused(`${good}${'&'.repeat(300)}`);
    assert.equal(readPageUrl(42 as unknown as string), null);
  });
});

describe('choosing a width to draw at', () => {
  test('the smallest that is sharp', () => {
    assert.equal(widthFor(100), 160);
    assert.equal(widthFor(160), 160);
    assert.equal(widthFor(161), 320);
    assert.equal(widthFor(200, 2), 640);
    assert.equal(widthFor(900, 2), 2400);
  });

  test('the largest when nothing is big enough, the smallest for nothing', () => {
    assert.equal(widthFor(5000), 2400);
    assert.equal(widthFor(Infinity), 2400);
    assert.equal(widthFor(0), 160);
    assert.equal(widthFor(-10), 160);
    assert.equal(widthFor(100, 0), 160);
  });
});
