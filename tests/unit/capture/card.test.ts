// SPDX-License-Identifier: GPL-3.0-or-later
// The capture card's rules: how cards stack and go, what the pointer and
// the keyboard on one change, which card the keyboard reaches and what
// each key does there, pinning, a card sent on staying until it is closed,
// and the names a capture is saved by.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  actionOfKey,
  addCard,
  CARD_ACTIONS,
  CARD_KEYS,
  CARD_MS,
  type CardStack,
  captureSaveName,
  dropCards,
  dueCards,
  emptyStack,
  freeSaveName,
  holdCard,
  isCardAction,
  LEAVES,
  MAX_CARDS,
  MAX_PINS,
  moveKeys,
  nextDue,
  offeredOn,
  PIN_KEYS,
  pinCard,
  sentCard,
} from '../../../shared/capture/card';
import type { Capture } from '../../../shared/capture/types';

const capture = (n: number): Capture => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  kind: 'picture',
  width: 100 * n,
  height: 50 * n,
  scale: 2,
  at: n,
});

/** Cards for captures 1 to `count`, each added a second after the last. */
function stacked(count: number, start = 0): CardStack {
  let stack = emptyStack();
  for (let n = 1; n <= count; n++) {
    stack = addCard(stack, capture(n), start + n * 1000).stack;
  }
  return stack;
}

const ids = (stack: CardStack) => stack.cards.map(({ id }) => id);

describe('the stack', () => {
  test('a new card goes on top, and leaves CARD_MS after it came', () => {
    const stack = stacked(2);
    assert.deepEqual(ids(stack), [capture(2).id, capture(1).id]);
    assert.equal(stack.cards[0].until, 2000 + CARD_MS);
    assert.equal(stack.cards[0].held, false);
    assert.equal(nextDue(stack), 1000 + CARD_MS);
  });

  test('a card, and the picture pinned from it, say what it was taken of', () => {
    const taken = { ...capture(1), taken: 'window' as const };
    let stack = addCard(emptyStack(), taken, 1000).stack;
    assert.equal(stack.cards[0].taken, 'window');
    stack = pinCard(stack, taken.id) as CardStack;
    assert.deepEqual(stack.pins, [taken]);
    // One taken before it was noted says nothing of it.
    const old = addCard(emptyStack(), capture(2), 1000).stack;
    assert.equal('taken' in old.cards[0], false);
  });

  test('past the most, the oldest that nothing is on goes', () => {
    let stack = stacked(MAX_CARDS);
    stack = holdCard(stack, capture(1).id, true, 5000);
    const added = addCard(stack, capture(9), 6000);
    assert.equal(added.stack.cards.length, MAX_CARDS);
    // Capture 1 is held, so 2 goes in its place.
    assert.deepEqual(added.dropped, [capture(2).id]);
    assert.ok(ids(added.stack).includes(capture(1).id));
  });

  test('with something on every card, the oldest goes all the same', () => {
    let stack = stacked(MAX_CARDS);
    for (const { id } of stack.cards) stack = holdCard(stack, id, true, 5000);
    const added = addCard(stack, capture(9), 6000);
    assert.deepEqual(added.dropped, [capture(1).id]);
    assert.equal(ids(added.stack)[0], capture(9).id);
  });

  test('a capture that has a card already gets no second one', () => {
    const stack = stacked(2);
    const again = addCard(stack, capture(1), 9000);
    assert.equal(again.stack, stack);
    assert.deepEqual(again.dropped, []);
  });

  test('a card that nothing touches goes on time, and no sooner', () => {
    const stack = stacked(2);
    assert.deepEqual(dueCards(stack, 1000 + CARD_MS - 1).gone, []);
    const due = dueCards(stack, 1000 + CARD_MS);
    assert.deepEqual(due.gone, [capture(1).id]);
    assert.deepEqual(ids(due.stack), [capture(2).id]);
    assert.deepEqual(dueCards(due.stack, 2000 + CARD_MS).stack.cards, []);
  });

  test('a touched card stays, and goes CARD_MS after it is left', () => {
    let stack = stacked(1);
    stack = holdCard(stack, capture(1).id, true, 3000);
    assert.equal(stack.cards[0].until, null);
    assert.equal(nextDue(stack), null);
    // Long past its first time, it is still there.
    assert.deepEqual(dueCards(stack, 60_000).gone, []);
    stack = holdCard(stack, capture(1).id, false, 60_000);
    assert.equal(stack.cards[0].until, 60_000 + CARD_MS);
    assert.deepEqual(dueCards(stack, 60_000 + CARD_MS).gone, [capture(1).id]);
  });

  test('touching a card that isn’t there changes nothing', () => {
    const stack = stacked(1);
    assert.equal(holdCard(stack, capture(5).id, true, 0), stack);
  });

  test('a deleted capture takes its card and pin with it', () => {
    let stack = stacked(3);
    stack = pinCard(stack, capture(1).id) as CardStack;
    const dropped = dropCards(stack, [capture(1).id, capture(2).id]);
    assert.deepEqual(ids(dropped), [capture(3).id]);
    assert.deepEqual(dropped.pins, []);
    // Nothing of these: the same stack.
    assert.equal(dropCards(dropped, [capture(8).id]), dropped);
  });
});

describe('a card sent on', () => {
  test('stays until it is closed, saying where it went', () => {
    let stack = stacked(2);
    stack = sentCard(stack, capture(1).id, { to: 'recipe', job: 'run-1' });
    assert.equal(stack.cards[1].until, null);
    assert.deepEqual(stack.cards[1].sent, { to: 'recipe', job: 'run-1' });
    // The other card still goes on time; this one never does by itself.
    assert.equal(nextDue(stack), 2000 + CARD_MS);
    assert.deepEqual(dueCards(stack, 10 ** 12).gone, [capture(2).id]);
    assert.deepEqual(dropCards(stack, [capture(1).id]).cards.length, 1);
  });

  test('touched and left, it still stays', () => {
    let stack = stacked(1);
    stack = sentCard(stack, capture(1).id, { to: 'tool' });
    stack = holdCard(stack, capture(1).id, true, 3000);
    stack = holdCard(stack, capture(1).id, false, 4000);
    assert.equal(stack.cards[0].until, null);
    assert.equal(stack.cards[0].held, false);
    assert.deepEqual(dueCards(stack, 10 ** 12).gone, []);
  });

  test('pinned, it is a picture like any other', () => {
    let stack = stacked(1);
    stack = sentCard(stack, capture(1).id, { to: 'tool' });
    stack = pinCard(stack, capture(1).id) as CardStack;
    assert.deepEqual(stack.pins, [capture(1)]);
  });

  test('a card that isn’t there, or a pin, is no change', () => {
    let stack = stacked(2);
    stack = pinCard(stack, capture(1).id) as CardStack;
    assert.equal(sentCard(stack, capture(1).id, { to: 'tool' }), stack);
    assert.equal(sentCard(stack, capture(7).id, { to: 'tool' }), stack);
  });

  test('past the most cards, it can be the one that goes', () => {
    let stack = stacked(MAX_CARDS);
    stack = sentCard(stack, capture(1).id, { to: 'tool' });
    const added = addCard(stack, capture(9), 9000);
    assert.deepEqual(added.dropped, [capture(1).id]);
  });
});

describe('pinning', () => {
  test('a pinned picture leaves the stack and never goes by itself', () => {
    let stack = stacked(2);
    stack = pinCard(stack, capture(1).id) as CardStack;
    assert.deepEqual(ids(stack), [capture(2).id]);
    assert.deepEqual(stack.pins, [capture(1)]);
    assert.deepEqual(dueCards(stack, 10 ** 12).stack.pins, [capture(1)]);
    // Taken again, a pinned capture gets no card beside its pin.
    assert.equal(addCard(stack, capture(1), 9000).stack, stack);
  });

  test('past the most pinned, another is refused', () => {
    let stack = emptyStack();
    for (let n = 1; n <= MAX_PINS; n++) {
      stack = addCard(stack, capture(n), n).stack;
      stack = pinCard(stack, capture(n).id) as CardStack;
    }
    stack = addCard(stack, capture(99), 100).stack;
    assert.equal(pinCard(stack, capture(99).id), null);
  });
});

describe('what the keyboard reaches', () => {
  test('the newest card, with nothing on any', () => {
    assert.equal(stacked(3).keys, capture(3).id);
    assert.equal(emptyStack().keys, null);
  });

  test('the card the pointer is on, over the newest', () => {
    const stack = holdCard(stacked(3), capture(1).id, true, 0);
    assert.equal(stack.keys, capture(1).id);
  });

  test('Tab moves down the stack and round; ⇧Tab moves back', () => {
    let stack = stacked(3);
    stack = moveKeys(stack);
    assert.equal(stack.keys, capture(2).id);
    stack = moveKeys(stack);
    stack = moveKeys(stack);
    assert.equal(stack.keys, capture(3).id);
    stack = moveKeys(stack, true);
    assert.equal(stack.keys, capture(1).id);
    // A new card doesn't take the keys from the one moved to.
    stack = addCard(stack, capture(4), 9000).stack;
    assert.equal(stack.keys, capture(1).id);
  });

  test('once the card it was on goes, the newest has it', () => {
    let stack = moveKeys(stacked(3));
    stack = dropCards(stack, [capture(2).id]);
    assert.equal(stack.keys, capture(3).id);
    // Pinned pictures are never reached by the stack's keys.
    stack = pinCard(stack, capture(3).id) as CardStack;
    assert.equal(stack.keys, capture(1).id);
    stack = dropCards(stack, [capture(1).id]);
    assert.equal(stack.keys, null);
  });

  test('each key does one action, offered where it is pressed', () => {
    for (const [keys, place] of [
      [CARD_KEYS, 'card'],
      [PIN_KEYS, 'pin'],
    ] as const) {
      const seen = new Set<string>();
      for (const { key, action } of keys) {
        assert.ok(!seen.has(key), key);
        seen.add(key);
        assert.ok(offeredOn(action, place), `${key} on a ${place}`);
        assert.equal(actionOfKey(key, place), action);
      }
    }
    assert.equal(actionOfKey('Esc', 'card'), 'close');
    assert.equal(actionOfKey('Esc', 'pin'), 'unpin');
    assert.equal(actionOfKey('⌘P', 'pin'), null);
    assert.equal(actionOfKey('⌘Q', 'card'), null);
    assert.equal(actionOfKey('a', 'card'), null);
  });

  test('a card can’t be unpinned, nor a pin pinned or closed', () => {
    assert.equal(offeredOn('unpin', 'card'), false);
    assert.equal(offeredOn('pin', 'pin'), false);
    assert.equal(offeredOn('close', 'pin'), false);
  });
});

describe('actions', () => {
  test('only those listed are taken', () => {
    for (const action of CARD_ACTIONS) assert.ok(isCardAction(action));
    for (const other of ['open', '', 'DRAG', null, 3, {}]) {
      assert.equal(isCardAction(other), false);
    }
  });

  test('a card stays after a copy, a drag, a tool or a recipe', () => {
    for (const kept of ['copy', 'drag', 'text', 'tool', 'recipe'] as const) {
      assert.equal(LEAVES[kept], false, kept);
    }
    for (const gone of ['save', 'markup', 'close', 'delete'] as const) {
      assert.equal(LEAVES[gone], true, gone);
    }
  });
});

describe('names', () => {
  test('a capture is named by when it was taken, by this Mac’s clock', () => {
    const at = new Date(2026, 11, 3, 9, 5, 7).getTime();
    assert.equal(captureSaveName(at), 'Capture 2026-12-03 at 09.05.07.png');
  });

  test('a name taken gets a number, compared without regard to case', () => {
    const name = 'Capture 2026-12-03 at 09.05.07.png';
    assert.equal(freeSaveName(name, []), name);
    assert.equal(
      freeSaveName(name, [name.toLowerCase()]),
      'Capture 2026-12-03 at 09.05.07 2.png',
    );
    assert.equal(
      freeSaveName(name, [name, 'Capture 2026-12-03 at 09.05.07 2.png']),
      'Capture 2026-12-03 at 09.05.07 3.png',
    );
  });
});
