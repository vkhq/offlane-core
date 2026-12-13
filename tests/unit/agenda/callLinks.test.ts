// SPDX-License-Identifier: GPL-3.0-or-later
// Call links: only a known host with a meeting's path is ever offered, and
// what is offered is the link as it was checked.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  CALL_HOSTS,
  checkCallLink,
  findCallLink,
  linksIn,
} from '../../../shared/agenda/callLinks';

const event = (fields: {
  url?: string;
  location?: string;
  links?: string[];
}) => ({
  url: fields.url ?? '',
  location: fields.location ?? '',
  links: fields.links ?? [],
});

describe('the table', () => {
  const samples: [string, string][] = [
    ['https://zoom.us/j/1234567890?pwd=abc', 'Zoom'],
    ['https://us02web.zoom.us/j/85512345678', 'Zoom'],
    ['https://acme.zoom.us/my/sam.jones', 'Zoom'],
    ['https://zoomgov.com/j/1612345678', 'Zoom'],
    ['https://meet.google.com/abc-defg-hij', 'Google Meet'],
    ['https://meet.google.com/abc-defg-hij?authuser=1', 'Google Meet'],
    [
      'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%7d',
      'Microsoft Teams',
    ],
    ['https://teams.live.com/meet/9876543210', 'Microsoft Teams'],
    ['https://acme.webex.com/meet/sam', 'Webex'],
    ['https://acme.webex.com/acme/j.php?MTID=m123', 'Webex'],
    ['https://whereby.com/team-room', 'Whereby'],
    ['https://meet.jit.si/WeeklyPlanning', 'Jitsi Meet'],
    ['https://meet.goto.com/123456789', 'GoTo Meeting'],
    ['https://global.gotomeeting.com/join/123456789', 'GoTo Meeting'],
    ['https://facetime.apple.com/join#v=1&p=abc&k=def', 'FaceTime'],
    ['https://chime.aws/1234567890', 'Amazon Chime'],
    ['https://app.slack.com/huddle/T0123ABC/C0456DEF', 'Slack'],
  ];

  test('a meeting link of each service is found', () => {
    for (const [link, service] of samples) {
      const call = checkCallLink(link);
      assert.ok(call, link);
      assert.equal(call.service, service, link);
      assert.equal(call.url, new URL(link).href, link);
    }
  });

  test('every service in the table has a sample', () => {
    const tried = new Set(samples.map(([, service]) => service));
    for (const { service } of CALL_HOSTS)
      assert.ok(tried.has(service), service);
  });

  test('a known host with another path is no call', () => {
    for (const link of [
      'https://zoom.us/',
      'https://zoom.us/signin',
      'https://zoom.us/download',
      'https://meet.google.com/',
      'https://meet.google.com/landing',
      'https://teams.microsoft.com/',
      'https://whereby.com/a/b/c',
      'https://facetime.apple.com/',
      'https://app.slack.com/client/T01/C02',
    ]) {
      assert.equal(checkCallLink(link), null, link);
    }
  });
});

describe('hostile links', () => {
  test('a lookalike or borrowed host is refused', () => {
    for (const link of [
      'https://zoom.us.example.com/j/123456789',
      'https://example.com/zoom.us/j/123456789',
      'https://evilzoom.us/j/123456789',
      'https://meet.google.com.example.net/abc-defg-hij',
      'https://example.com/?u=https://meet.google.com/abc-defg-hij',
      // A Cyrillic о in place of an o.
      `https://zo${String.fromCharCode(0x43e)}m.us/j/123456789`,
      'https://zoom.us./j/123456789',
      'https://xn--zom-8cd.us/j/123456789',
    ]) {
      assert.equal(checkCallLink(link), null, link);
    }
  });

  test('anything but https on its own port, with no name before it', () => {
    for (const link of [
      'http://zoom.us/j/123456789',
      'zoommtg://zoom.us/join?confno=123',
      'javascript:alert(1)//zoom.us/j/1',
      'https://sam:secret@zoom.us/j/123456789',
      'https://zoom.us@example.com/j/123456789',
      'https://zoom.us:8443/j/123456789',
      'https://zoom.us\\@example.com/j/1',
      'https://zoom.us/j/1 23',
      'https://zoom.us/j/1\n',
      ` https://zoom.us/j/123456789`,
      `https://zoom.us/j/${'1'.repeat(3000)}`,
    ]) {
      assert.equal(checkCallLink(link), null, JSON.stringify(link));
    }
    assert.equal(checkCallLink(42), null);
    assert.equal(checkCallLink(null), null);
  });

  test('the default port written out is the same link', () => {
    assert.deepEqual(checkCallLink('https://zoom.us:443/j/123456789'), {
      url: 'https://zoom.us/j/123456789',
      service: 'Zoom',
    });
  });

  test('the host is matched however it is written', () => {
    assert.deepEqual(checkCallLink('HTTPS://ZOOM.US/j/123456789'), {
      url: 'https://zoom.us/j/123456789',
      service: 'Zoom',
    });
  });
});

describe('finding the call in an event', () => {
  test('links in text end before the punctuation around them', () => {
    assert.deepEqual(
      linksIn(
        'Join: <https://zoom.us/j/1>. Or (https://meet.jit.si/Room), then',
      ),
      ['https://zoom.us/j/1', 'https://meet.jit.si/Room'],
    );
    assert.deepEqual(linksIn('nothing here, and http://zoom.us/j/1'), []);
  });

  test('its own link, then its place, then its notes', () => {
    const zoom = 'https://zoom.us/j/111111111';
    const meet = 'https://meet.google.com/abc-defg-hij';
    const jitsi = 'https://meet.jit.si/Room';
    assert.equal(
      findCallLink(event({ url: zoom, location: meet, links: [jitsi] }))?.url,
      zoom,
    );
    assert.equal(
      findCallLink(event({ location: `Room 4 / ${meet}`, links: [jitsi] }))
        ?.url,
      meet,
    );
    assert.equal(findCallLink(event({ links: [jitsi] }))?.url, jitsi);
  });

  test('a lure before the real link is passed over', () => {
    const call = findCallLink(
      event({
        location: 'https://zoom.us.example.com/j/1',
        links: [
          'https://example.com/login',
          'https://teams.microsoft.com/l/meetup-join/19%3a1/0',
        ],
      }),
    );
    assert.equal(call?.service, 'Microsoft Teams');
  });

  test('an event with no call has none', () => {
    assert.equal(findCallLink(event({ location: 'Room 4' })), null);
    assert.equal(
      findCallLink(event({ url: 'https://example.com/agenda' })),
      null,
    );
  });
});
