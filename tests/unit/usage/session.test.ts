// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  createSessions,
  MAX_ENGAGEMENT_MS,
  SESSION_GAP_MS,
} from '../../../src/usage/session';

const START = 1_800_000_000_000;
const MINUTE = 60_000;

/** Sessions over a clock the test moves by hand. */
function rig() {
  let at = START;
  const sessions = createSessions({ now: () => at });
  return {
    sessions,
    pass: (ms: number) => {
      at += ms;
    },
    seconds: () => Math.floor(at / 1000),
  };
}

describe('which session an event belongs to', () => {
  test('the first event starts one, named by its start in seconds', () => {
    const { sessions, pass, seconds } = rig();
    pass(1_500);
    assert.equal(sessions.stamp().session_id, seconds());
  });

  test('events less than 30 minutes apart share a session', () => {
    const { sessions, pass } = rig();
    const first = sessions.stamp().session_id;
    // Each is within the gap of the one before, though the last is well
    // over 30 minutes after the first.
    for (let i = 0; i < 4; i += 1) {
      pass(SESSION_GAP_MS - 1);
      assert.equal(sessions.stamp().session_id, first);
    }
  });

  test('the first event after 30 minutes with none starts a new one', () => {
    const { sessions, pass, seconds } = rig();
    const first = sessions.stamp().session_id;
    pass(SESSION_GAP_MS);
    const second = sessions.stamp().session_id;
    assert.notEqual(second, first);
    assert.equal(second, seconds());
  });

  test('a background event keeps a session going, and can start one', () => {
    const { sessions, pass, seconds } = rig();
    const first = sessions.stamp({ background: true }).session_id;
    assert.equal(first, seconds());
    pass(20 * MINUTE);
    assert.equal(sessions.stamp({ background: true }).session_id, first);
    pass(20 * MINUTE);
    assert.equal(sessions.stamp().session_id, first);
  });

  test('a reset starts a new session and counts from nothing', () => {
    const { sessions, pass, seconds } = rig();
    sessions.focus(true);
    const first = sessions.stamp().session_id;
    pass(5_000);
    sessions.reset();
    pass(2_000);
    const next = sessions.stamp();
    assert.notEqual(next.session_id, first);
    assert.equal(next.session_id, seconds());
    assert.equal(next.engagement_time_msec, 1);
    // The window is still focused, so time counts on from there.
    pass(3_000);
    assert.equal(sessions.stamp().engagement_time_msec, 3_000);
  });

  test('a clock set back keeps the session and gives no negative time', () => {
    const { sessions, pass } = rig();
    sessions.focus(true);
    const first = sessions.stamp();
    pass(-10_000);
    const next = sessions.stamp();
    assert.equal(next.session_id, first.session_id);
    assert.equal(next.engagement_time_msec, 1);
  });
});

describe('time in view', () => {
  test('with nothing in view, an event carries the least there is', () => {
    const { sessions, pass } = rig();
    sessions.stamp();
    pass(10_000);
    assert.equal(sessions.stamp().engagement_time_msec, 1);
  });

  test('counts while the main window is focused, since the event before', () => {
    const { sessions, pass } = rig();
    sessions.focus(true);
    sessions.stamp();
    pass(5_000);
    assert.equal(sessions.stamp().engagement_time_msec, 5_000);
    pass(1_200);
    assert.equal(sessions.stamp().engagement_time_msec, 1_200);
    // Two at the same moment: the second has nothing new to carry.
    assert.equal(sessions.stamp().engagement_time_msec, 1);
  });

  test('does not count while the window is not focused', () => {
    const { sessions, pass } = rig();
    sessions.stamp();
    sessions.focus(true);
    pass(3_000);
    sessions.focus(false);
    pass(60_000);
    sessions.focus(true);
    pass(4_000);
    sessions.focus(false);
    pass(60_000);
    assert.equal(sessions.stamp().engagement_time_msec, 7_000);
  });

  test('counts while the launcher panel is shown', () => {
    const { sessions, pass } = rig();
    sessions.stamp();
    sessions.panel(true);
    pass(2_500);
    sessions.panel(false);
    pass(30_000);
    assert.equal(sessions.stamp().engagement_time_msec, 2_500);
  });

  test('the window and the panel together count once', () => {
    const { sessions, pass } = rig();
    sessions.stamp();
    sessions.focus(true);
    pass(1_000);
    sessions.panel(true);
    pass(1_000);
    sessions.focus(false);
    pass(1_000);
    sessions.panel(false);
    pass(1_000);
    assert.equal(sessions.stamp().engagement_time_msec, 3_000);
  });

  test('being told the same thing twice changes nothing', () => {
    const { sessions, pass } = rig();
    sessions.stamp();
    sessions.focus(true);
    pass(1_000);
    sessions.focus(true);
    pass(1_000);
    sessions.focus(false);
    sessions.focus(false);
    assert.equal(sessions.stamp().engagement_time_msec, 2_000);
  });

  test('a background event carries 1 and leaves the time for the next', () => {
    const { sessions, pass } = rig();
    sessions.focus(true);
    sessions.stamp();
    pass(4_000);
    assert.equal(sessions.stamp({ background: true }).engagement_time_msec, 1);
    pass(1_000);
    assert.equal(sessions.stamp().engagement_time_msec, 5_000);
  });

  test('one event carries 30 minutes at most', () => {
    const { sessions, pass } = rig();
    sessions.focus(true);
    sessions.stamp();
    // Background events keep the session going past half an hour.
    pass(20 * MINUTE);
    sessions.stamp({ background: true });
    pass(20 * MINUTE);
    assert.equal(sessions.stamp().engagement_time_msec, MAX_ENGAGEMENT_MS);
  });

  test('a new session does not carry time from before it', () => {
    const { sessions, pass } = rig();
    sessions.focus(true);
    sessions.stamp();
    // Left focused over a long lunch: none of it is use.
    pass(3 * 60 * MINUTE);
    assert.equal(sessions.stamp().engagement_time_msec, 1);
    pass(2_000);
    assert.equal(sessions.stamp().engagement_time_msec, 2_000);
  });
});
