'use strict';

// ── Phase 2 duel-core tests ─────────────────────────────────────────────────
// Run: node online/duel/state.test.js
// Focus: criterion 7 (no hidden-info leak) + criterion 3 (correct visibility) +
// structural ownership rejection. No test framework — plain asserts + a tally.

const assert = require('assert');
const S = require('./state');
const { apply } = require('./actions');
const { viewFor, spectatorView } = require('./view');
const { validate } = require('../validate');

let passed = 0;
function ok(label, fn) {
  fn();
  passed++;
  console.log('  ✓ ' + label);
}

// Build a 5-card deck of sentinel cards with a recognisable prefix.
function deckOf(prefix) {
  return Array.from({ length: 5 }, (_, i) => ({ cardKey: `${prefix}_${i}`, rarity: '', imgFile: '' }));
}

console.log('duel core — visibility + ownership');

// ── Setup: two seats, decks loaded, hands drawn, face-down + face-up monsters ─
const game = S.createGame('a'.repeat(32), 'b'.repeat(32));
assert.strictEqual(apply(game, 0, 'loadDeck', { deck: deckOf('P0_DECKSECRET') }).ok, true);
assert.strictEqual(apply(game, 1, 'loadDeck', { deck: deckOf('P1_DECKSECRET') }).ok, true);
apply(game, 0, 'ready', {});
apply(game, 1, 'ready', {});
apply(game, 0, 'draw', { n: 3 });
apply(game, 1, 'draw', { n: 3 });

// Seat 1 sets a monster FACE-DOWN (secret) and places another FACE-UP (public).
const p1Hand = game.players[1].hand;
const faceDownIid = p1Hand[0].iid;
const faceUpIid   = p1Hand[1].iid;
// Tag the underlying cards so we can grep the serialized view for leaks.
game.players[1].hand.find(c => c.iid === faceDownIid).cardKey = 'P1_FACEDOWN_SECRET';
game.players[1].hand.find(c => c.iid === faceUpIid).cardKey   = 'P1_PUBLIC_MONSTER';
assert.strictEqual(apply(game, 1, 'move', { iid: faceDownIid, zone: 'monster', slot: 0, faceDown: true, position: 'def' }).ok, true);
assert.strictEqual(apply(game, 1, 'move', { iid: faceUpIid,   zone: 'monster', slot: 1, faceDown: false, position: 'atk' }).ok, true);

// ── Criterion 7: seat 0's view must not leak ANY of seat 1's hidden identities ─
const oppView = JSON.stringify(viewFor(game, 0));

ok('opponent deck identities never appear in the snapshot', () => {
  assert.ok(!oppView.includes('P1_DECKSECRET'), 'deck identity leaked to opponent');
});
ok('opponent hand identities never appear in the snapshot', () => {
  // The remaining (undrawn-into-field) hand cards of seat 1 stay hidden.
  const leaked = game.players[1].hand.some(c => oppView.includes(c.cardKey));
  assert.ok(!leaked, 'a hand identity leaked to opponent');
});
ok('opponent face-down monster identity is hidden', () => {
  assert.ok(!oppView.includes('P1_FACEDOWN_SECRET'), 'face-down identity leaked');
});
ok('deck is exposed as a count only, never as an array of cards', () => {
  const v = viewFor(game, 0);
  assert.strictEqual(typeof v.opp.deckCount, 'number');
  assert.strictEqual(v.opp.deck, undefined);
  assert.strictEqual(v.self.deck, undefined);
});

// ── Criterion 3: public things ARE visible with correct visibility ───────────
ok('opponent face-up monster IS visible to the other player', () => {
  assert.ok(oppView.includes('P1_PUBLIC_MONSTER'), 'face-up monster should be visible');
});
ok('opponent hand back-count is exposed (length without identity)', () => {
  const v = viewFor(game, 0);
  assert.strictEqual(v.opp.handCount, game.players[1].hand.length);
  assert.ok(v.opp.hand.every(c => c.hidden === true && c.cardKey === undefined));
});
ok('a player sees their OWN hand identities', () => {
  const selfView = JSON.stringify(viewFor(game, 1));
  assert.ok(game.players[1].hand.every(c => selfView.includes(c.cardKey)));
});
ok('a face-down card owner still sees its own identity', () => {
  const v = viewFor(game, 1);
  assert.strictEqual(v.self.monster[0].cardKey, 'P1_FACEDOWN_SECRET');
  assert.strictEqual(v.self.monster[0].faceDown, true);
});

// ── Ownership: you cannot act on a card that isn't yours ─────────────────────
ok('moving an opponent-owned card is rejected (not_your_card)', () => {
  const oppCardIid = game.players[1].monster[1].iid; // seat 1's face-up monster
  const res = apply(game, 0, 'move', { iid: oppCardIid, zone: 'graveyard' });
  assert.strictEqual(res.error, 'not_your_card');
});
ok('occupied slot rejects a second card (slot_occupied)', () => {
  const handCard = game.players[0].hand[0].iid;
  const res = apply(game, 0, 'move', { iid: handCard, zone: 'monster', slot: 1 });
  // seat 0 slot 1 is empty, so this should succeed; now try slot already filled
  assert.strictEqual(res.ok, true);
  const handCard2 = game.players[0].hand[0].iid;
  const res2 = apply(game, 0, 'move', { iid: handCard2, zone: 'monster', slot: 1 });
  assert.strictEqual(res2.error, 'slot_occupied');
});

// ── metaOverride: Level / Attribute / Type of a face-up monster ──────────────
ok('metaOverride sets level/attribute/race on your own face-up monster', () => {
  const res = apply(game, 1, 'metaOverride', { iid: faceUpIid, level: 7, attribute: 'FIRE', race: 'Dragon' });
  assert.strictEqual(res.ok, true);
  const card = game.players[1].monster[1];
  assert.strictEqual(card.levelOverride, 7);
  assert.strictEqual(card.attrOverride, 'FIRE');
  assert.strictEqual(card.raceOverride, 'Dragon');
});
ok('metaOverride with null clears an override', () => {
  apply(game, 1, 'metaOverride', { iid: faceUpIid, level: null });
  assert.strictEqual(game.players[1].monster[1].levelOverride, null);
});
ok('metaOverride is rejected on a face-down monster', () => {
  const res = apply(game, 1, 'metaOverride', { iid: faceDownIid, level: 2 });
  assert.strictEqual(res.error, 'card_face_down');
});
ok('metaOverride on an opponent-owned card is rejected', () => {
  const res = apply(game, 0, 'metaOverride', { iid: faceUpIid, level: 3 });
  assert.strictEqual(res.error, 'not_your_card');
});
ok('metaOverride fields surface in the snapshot view', () => {
  apply(game, 1, 'metaOverride', { iid: faceUpIid, attribute: 'WIND' });
  const v = viewFor(game, 1);
  assert.strictEqual(v.self.monster[1].attrOverride, 'WIND');
});

// ── Targeting your OWN monster is allowed (self-target) ──────────────────────
ok('a player can target their own monster (targetOwnerSeat = self)', () => {
  const res = apply(game, 1, 'target', { iid: faceUpIid });
  assert.strictEqual(res.ok, true);
  const last = game.log[game.log.length - 1];
  assert.strictEqual(last.type, 'target');
  assert.strictEqual(last.targetOwnerSeat, 1);
  assert.strictEqual(last.seat, 1);
});

// ── Misc actions ─────────────────────────────────────────────────────────────
ok('coin + dice produce in-range public results in the log', () => {
  apply(game, 0, 'coin', {});
  apply(game, 0, 'dice', {});
  const coin = [...game.log].reverse().find(e => e.type === 'coin');
  const dice = [...game.log].reverse().find(e => e.type === 'dice');
  assert.ok(['heads', 'tails'].includes(coin.result));
  assert.ok(dice.result >= 1 && dice.result <= 6);
});
ok('turn token only passes for the current holder', () => {
  game.turn = 0;
  assert.strictEqual(apply(game, 1, 'passTurn', {}).error, 'not_your_turn');
  assert.strictEqual(apply(game, 0, 'passTurn', {}).ok, true);
  assert.strictEqual(game.turn, 1);
});
ok('lookDeck returns a PRIVATE payload, not a broadcast field', () => {
  const res = apply(game, 0, 'lookDeck', {});
  assert.ok(res.private && Array.isArray(res.private.cards));
  // And the public log only records that a look happened, not the contents.
  const entry = [...game.log].reverse().find(e => e.type === 'lookDeck');
  assert.ok(entry && entry.cards === undefined);
});
// ── Maximum (2027 field): centre zone + [L]/[R] spots, sides stay playable ────
function maxGame() {
  const g = S.createGame('a'.repeat(32), 'b'.repeat(32));
  for (const seat of [0, 1]) {
    S.loadDeck(g, seat, Array.from({ length: 10 }, (_, i) => ({ cardKey: `M${seat}_${i}` })));
    S.draw(g, seat, 10);
  }
  return g;
}
// Seat 0 Maximum Summons hand cards 0/1/2 as L/centre/R.
function summonMax(g) {
  const [l, c, r] = g.players[0].hand;
  assert.strictEqual(apply(g, 0, 'maximumSummon', { leftIid: l.iid, centerIid: c.iid, rightIid: r.iid }).ok, true);
  return { l, c, r, b: g.players[0] };
}
const put = (g, seat, zone, slot, extra) =>
  apply(g, seat, 'move', { iid: g.players[seat].hand[0].iid, zone, slot, ...extra });

ok('maximumSummon clears the field, fills the centre, leaves the sides playable', () => {
  const g = maxGame();
  const b = g.players[0];
  for (const i of [0, 1, 2]) put(g, 0, 'monster', i);
  const { l, c, r } = summonMax(g);
  assert.strictEqual(b.graveyard.length, 3);
  assert.deepStrictEqual(b.monster, [null, c, null]);
  assert.deepStrictEqual(b.monsterMax, [l, r]);
  assert.strictEqual(b.maximum, true);
  // Both neighbours may be in Defense Position, Set or face-up.
  assert.strictEqual(put(g, 0, 'monster', 0, { position: 'def', faceDown: true }).ok, true);
  assert.strictEqual(put(g, 0, 'monster', 2, { position: 'atk' }).ok, true);
  assert.strictEqual(apply(g, 0, 'position', { iid: b.monster[2].iid, position: 'def' }).ok, true);
  assert.deepStrictEqual([b.monster[0].position, b.monster[0].faceDown, b.monster[2].position], ['def', true, 'def']);
});
ok('an invalid maximumSummon changes nothing', () => {
  const g = maxGame();
  put(g, 0, 'monster', 0);
  const before = JSON.stringify(g);
  const [x, y] = g.players[0].hand;
  const foreign = g.players[1].hand[0];
  const onField = g.players[0].monster[0];
  const go = r => apply(g, 0, 'maximumSummon', { leftIid: x.iid, centerIid: y.iid, rightIid: r }).error;
  assert.strictEqual(go(x.iid), 'bad_payload');
  assert.strictEqual(go(foreign.iid), 'not_your_card');
  assert.strictEqual(go(onField.iid), 'not_in_hand');
  assert.strictEqual(JSON.stringify(g), before);
});
ok('the [L]/[R] spots only exist while Maximum mode is on', () => {
  const g = maxGame();
  for (const zone of ['monster', 'spellTrap']) {
    assert.strictEqual(put(g, 0, zone + 'Max', 0).error, 'maximum_off');
    assert.strictEqual(apply(g, 0, 'maximum', { zone, on: true }).ok, true);
    assert.strictEqual(put(g, 0, zone + 'Max', 0).ok, true);
    assert.strictEqual(apply(g, 0, 'maximum', { zone, on: false }).error, 'maximum_in_play');
  }
});
ok('a Maximum Monster can never be in Defense Position or face-down', () => {
  const g = maxGame();
  const { l, c, r } = summonMax(g);
  for (const { iid } of [l, c, r]) {
    assert.strictEqual(apply(g, 0, 'position', { iid }).error, 'maximum_no_defense');
    assert.strictEqual(apply(g, 0, 'flip', { iid }).error, 'maximum_no_defense');
  }
  // Built by hand around a Set centre piece, it ends up face-up in ATK too.
  put(g, 1, 'monster', 1, { position: 'def', faceDown: true });
  apply(g, 1, 'maximum', { on: true });
  put(g, 1, 'monsterMax', 0);
  put(g, 1, 'monsterMax', 1);
  const centre = g.players[1].monster[1];
  assert.deepStrictEqual([centre.position, centre.faceDown], ['atk', false]);
});
ok('a Maximum Monster cannot be split, and its pieces leave together', () => {
  const g = maxGame();
  const { l, c, r, b } = summonMax(g);
  put(g, 0, 'monster', 0);
  assert.strictEqual(apply(g, 0, 'move', { iid: l.iid, zone: 'monster', slot: 2 }).error, 'maximum_locked');
  assert.strictEqual(apply(g, 0, 'move', { iid: r.iid, zone: 'graveyard' }).ok, true);
  assert.deepStrictEqual(b.graveyard, [l, c, r]);
  assert.deepStrictEqual(b.monsterMax, [null, null]);
  assert.strictEqual(b.maximum, false);
  assert.ok(b.monster[0], 'the neighbouring monster stays');
});
ok('control of a Maximum Monster cannot change; its neighbours can', () => {
  const g = maxGame();
  const { l, c, b } = summonMax(g);
  put(g, 0, 'monster', 0);
  assert.strictEqual(apply(g, 1, 'takeControl', { iid: c.iid, slot: 0 }).error, 'maximum_no_control');
  assert.ok(apply(g, 1, 'takeControl', { iid: l.iid, slot: 0 }).error);
  assert.strictEqual(apply(g, 1, 'takeControl', { iid: b.monster[0].iid, slot: 0 }).ok, true);
});
ok('any Maximum piece attacks as the centre, flagged for MAX ATK damage', () => {
  const g = maxGame();
  const { l, c } = summonMax(g);
  put(g, 1, 'monster', 0);
  apply(g, 0, 'attack', { attackerIid: l.iid, defenderSlot: 0 });
  let e = g.log[g.log.length - 1];
  assert.deepStrictEqual([e.attackerIid, e.attackerMax, e.defenderMax], [c.iid, true, false]);
  apply(g, 1, 'attack', { attackerIid: g.players[1].monster[0].iid, defenderSlot: 1 });
  e = g.log[g.log.length - 1];
  assert.deepStrictEqual([e.attackerMax, e.defenderMax], [false, true]);
});
ok('a Set card in a Spell/Trap Maximum spot stays hidden from everyone else', () => {
  const g = maxGame();
  apply(g, 1, 'maximum', { zone: 'spellTrap', on: true });
  g.players[1].hand[0].cardKey = 'P1_STMAX_SECRET';
  put(g, 1, 'spellTrapMax', 1, { faceDown: true });
  assert.ok(!JSON.stringify(viewFor(g, 0)).includes('P1_STMAX_SECRET'));
  assert.ok(!JSON.stringify(spectatorView(g)).includes('P1_STMAX_SECRET'));
  assert.strictEqual(viewFor(g, 1).self.spellTrapMax[1].cardKey, 'P1_STMAX_SECRET');
});
ok('a 3-piece Maximum Spell/Trap needs free spots and moves nothing else', () => {
  const g = maxGame();
  const b = g.players[0];
  put(g, 0, 'monster', 1);
  put(g, 0, 'spellTrap', 1);
  const [l, c, r] = b.hand;
  const go = () => apply(g, 0, 'maximumSummon', { zone: 'spellTrap', leftIid: l.iid, centerIid: c.iid, rightIid: r.iid });
  assert.strictEqual(go().error, 'slot_occupied');
  assert.strictEqual(b.maximumST, false);
  apply(g, 0, 'move', { iid: b.spellTrap[1].iid, zone: 'hand' });
  assert.strictEqual(go().ok, true);
  assert.deepStrictEqual([b.spellTrapMax, b.spellTrap[1]], [[l, r], c]);
  assert.strictEqual(b.graveyard.length, 0);
  assert.ok(b.monster[1]);
});
ok('validate accepts the Maximum payloads and bounds slots per zone', () => {
  const v = (action, payload) => validate('duel:action', { action, payload });
  assert.ok(v('move', { iid: 'a', zone: 'monsterMax', slot: 1 }));
  assert.ok(!v('move', { iid: 'a', zone: 'monsterMax', slot: 2 }));
  assert.ok(v('maximumSummon', { centerIid: 'a', leftIid: 'b', rightIid: 'c' }));
  assert.ok(!v('maximumSummon', { centerIid: 'a', leftIid: 'b' }));
  assert.ok(v('maximum', { zone: 'spellTrap', on: true }));
  assert.ok(!v('maximum', { zone: 'deck' }));
});

// Runs LAST: dropping LP to 0 clamps at 0 AND triggers auto-loss (game.ended),
// which blocks every further non-surrender action — so keep this after the rest.
ok('lp clamps at 0 and reaching 0 triggers auto-loss', () => {
  apply(game, 0, 'lp', { mode: 'set', value: 8000 });
  apply(game, 0, 'lp', { mode: 'delta', value: -10000 });
  assert.strictEqual(game.players[0].lp, 0);
  assert.strictEqual(game.ended, true);
  assert.strictEqual(game.winner, 1);
  // Once the game is over, non-surrender actions are rejected.
  assert.strictEqual(apply(game, 0, 'coin', {}).error, 'game_over');
});

console.log(`\n${passed} checks passed.`);
