'use strict';

// ── Duel game state (Phase 2) ───────────────────────────────────────────────
//
// PURE data structure + low-level structural mutators. NO networking, NO game
// rules. The server is a "dumb board" à la Duelingbook: it tracks where opaque
// card instances sit, never what they mean. Rule automation (Phase 5) will be a
// separate layer ON TOP of this — it must never be needed to read/move a card.
//
// A card INSTANCE is opaque to the server:
//   { iid, cardKey, rarity, imgFile, faceDown:bool, position:'atk'|'def' }
// cardKey/rarity/imgFile come straight from the client's deck (the client owns
// cards.json + image-urls.json). The server only assigns the unique `iid` and
// shuffles/moves instances. `faceDown`/`position` are board state, not identity.

const STARTING_LP = 8000;
const MONSTER_SLOTS    = 3;
const SPELLTRAP_SLOTS  = 3;
const FIELD_SLOTS      = 1;
const MAX_SIDE_SLOTS   = 2;   // [L] = 0, [R] = 1, on either side of the centre zone
const CENTRE           = 1;   // index of the centre Monster / Spell-Trap zone
const MAX_DECK         = 100; // structural payload bound (legality is à l'honneur)
const MAX_EXTRA_DECK   = 15;
const MAX_DRAW         = 20;

// Zones that hold an ordered array of instances (piles).
const PILE_ZONES  = new Set(['hand', 'deck', 'extraDeck', 'graveyard']);
// Zones that hold a fixed number of single-card slots.
// `monsterMax` / `spellTrapMax` are the two extra spots around the CENTRE zone that
// hold the [L] and [R] pieces of a Maximum card. They only exist on the board while
// the matching Maximum-mode flag is on; the left/right main zones stay playable.
const SLOT_ZONES  = {
  monster: MONSTER_SLOTS, spellTrap: SPELLTRAP_SLOTS, field: FIELD_SLOTS,
  monsterMax: MAX_SIDE_SLOTS, spellTrapMax: MAX_SIDE_SLOTS,
};
// Extra zone → the board flag that makes it available.
const MAX_FLAGS   = { monsterMax: 'maximum', spellTrapMax: 'maximumST' };
const ALL_ZONES   = new Set([...PILE_ZONES, ...Object.keys(SLOT_ZONES)]);

// ── Construction ────────────────────────────────────────────────────────────

function createBoard(token) {
  return {
    token,                 // stable player identity (for reconnection)
    lp:        STARTING_LP,
    hand:      [],
    deck:      [],         // top of deck = index 0
    extraDeck: [],         // Fusion/Ritual monsters — private, owner-only
    graveyard: [],
    monster:   new Array(MONSTER_SLOTS).fill(null),
    spellTrap: new Array(SPELLTRAP_SLOTS).fill(null),
    field:     new Array(FIELD_SLOTS).fill(null),
    monsterMax:   new Array(MAX_SIDE_SLOTS).fill(null),
    spellTrapMax: new Array(MAX_SIDE_SLOTS).fill(null),
    maximum:   false,      // Monster Maximum mode: opens the monsterMax spots
    maximumST: false,      // Spell/Trap Maximum mode: opens the spellTrapMax spots
  };
}

function createGame(seat0Token, seat1Token) {
  return {
    _iidSeq:    0,
    _readyMask: 0,         // bits 0|1: which seats have pressed ready
    turn:       0,         // seat index currently holding the turn token
    started:    false,
    ended:      false,
    winner:     null,      // seat index of winner on surrender, else null
    tossWinner: null,      // seat that won the coin toss (gets to pick first/second)
    players: { 0: createBoard(seat0Token), 1: createBoard(seat1Token) },
    log:     [],           // public ephemeral events (coin/dice/reveal/lp/turn…)
  };
}

// ── iid + log helpers ───────────────────────────────────────────────────────

function nextIid(game) {
  return 'i' + (++game._iidSeq).toString(36);
}

const MAX_LOG = 100;
function pushLog(game, entry) {
  game.log.push({ ...entry, ts: Date.now() });
  if (game.log.length > MAX_LOG) game.log.shift();
}

// ── Instance normalisation ──────────────────────────────────────────────────
// Turn a raw client-sent card descriptor into a server instance. We keep ONLY
// the opaque identity fields + board flags; anything else is dropped so a client
// cannot smuggle extra state into the authoritative game.
function makeInstance(game, raw) {
  return {
    iid:      nextIid(game),
    cardKey:  String(raw && raw.cardKey != null ? raw.cardKey : ''),
    rarity:   raw && raw.rarity  != null ? String(raw.rarity)  : '',
    imgFile:  raw && raw.imgFile != null ? String(raw.imgFile) : '',
    faceDown: false,
    position: 'atk',
    atkOverride: null,
    defOverride: null,
    levelOverride: null,
    attrOverride: null,
    raceOverride: null,
  };
}

// ── Lookup ──────────────────────────────────────────────────────────────────
// Find a card instance owned by `seat` by its iid. Returns { zone, index, card }
// or null. This is the ownership gate: a card that is not in THIS seat's zones is
// not theirs to touch.
function locate(game, seat, iid) {
  const board = game.players[seat];
  if (!board) return null;
  for (const zone of PILE_ZONES) {
    const idx = board[zone].findIndex(c => c && c.iid === iid);
    if (idx !== -1) return { zone, index: idx, card: board[zone][idx] };
  }
  for (const zone of Object.keys(SLOT_ZONES)) {
    const idx = board[zone].findIndex(c => c && c.iid === iid);
    if (idx !== -1) return { zone, index: idx, card: board[zone][idx] };
  }
  return null;
}

// Remove a card from where it currently sits (pile splice / slot null-out).
function removeAt(board, loc) {
  if (PILE_ZONES.has(loc.zone)) {
    return board[loc.zone].splice(loc.index, 1)[0];
  }
  const card = board[loc.zone][loc.index];
  board[loc.zone][loc.index] = null;
  return card;
}

// ── Maximum unit ────────────────────────────────────────────────────────────
// The 3 pieces [L, centre, R] of a complete Maximum Monster, or null.
function maxUnit(board) {
  const [l, r] = board.monsterMax;
  const c = board.monster[CENTRE];
  return l && c && r ? [l, c, r] : null;
}

// A complete Maximum Monster is always face-up in Attack Position.
function normalizeMaxUnit(board) {
  for (const card of maxUnit(board) || []) { card.faceDown = false; card.position = 'atk'; }
}

// ── Mutators (structural only — they assume the caller already validated) ────

function loadDeck(game, seat, instances) {
  const board = game.players[seat];
  board.deck = instances.slice(0, MAX_DECK).map(raw => makeInstance(game, raw));
}

function loadExtraDeck(game, seat, instances) {
  const board = game.players[seat];
  board.extraDeck = instances.slice(0, MAX_EXTRA_DECK).map(raw => makeInstance(game, raw));
}

function shuffle(game, seat) {
  const deck = game.players[seat].deck;
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
}

function draw(game, seat, n) {
  const board = game.players[seat];
  const count = Math.max(0, Math.min(n, board.deck.length, MAX_DRAW));
  const drawn = board.deck.splice(0, count);
  for (const c of drawn) { c.faceDown = false; c.position = 'atk'; }
  board.hand.push(...drawn);
  return count;
}

// Move a located card to a destination. dest:
//   { zone, slot?, deckPos?:'top'|'bottom'|'shuffle', faceDown?, position? }
// Returns { ok } or { error }. Structural rules only:
//  - destination zone must exist;
//  - slot zones: slot index in range and target slot empty (or it's the same slot).
function move(game, seat, loc, dest) {
  const board = game.players[seat];
  const zone  = dest.zone;
  if (!ALL_ZONES.has(zone)) return { error: 'bad_zone' };

  if (zone in SLOT_ZONES) {
    const slot = dest.slot;
    if (!Number.isInteger(slot) || slot < 0 || slot >= SLOT_ZONES[zone])
      return { error: 'bad_slot' };
    if (zone in MAX_FLAGS && !board[MAX_FLAGS[zone]]) return { error: 'maximum_off' };
    const occupant = board[zone][slot];
    const sameSlot = loc.zone === zone && loc.index === slot;
    if (occupant && !sameSlot) return { error: 'slot_occupied' };
  }

  const card = removeAt(board, loc);

  // Apply optional state flags requested by the move.
  if (typeof dest.faceDown === 'boolean') card.faceDown = dest.faceDown;
  if (dest.position === 'atk' || dest.position === 'def') card.position = dest.position;

  if (zone in SLOT_ZONES) {
    board[zone][dest.slot] = card;
    // Spell/Trap and Field zones have no ATK/DEF orientation — always upright.
    if (zone !== 'monster') card.position = 'atk';
    if (zone === 'monsterMax') card.faceDown = false; // Maximum pieces are never Set
    normalizeMaxUnit(board);
  } else if (zone === 'deck') {
    card.faceDown = false; card.position = 'atk';
    const where = dest.deckPos || 'top';
    if (where === 'bottom')       board.deck.push(card);
    else if (where === 'shuffle') { board.deck.push(card); shuffle(game, seat); }
    else                          board.deck.unshift(card); // top
  } else { // hand, extraDeck, or graveyard
    if (zone === 'hand')      { card.faceDown = false; card.position = 'atk'; }
    if (zone === 'graveyard') { card.faceDown = false; }
    // extraDeck: preserve face state (caller sets faceDown if desired)
    board[zone].push(card);
  }
  return { ok: true };
}

// Relocate a monster from one seat's board straight onto another seat's board
// — e.g. a card effect that seizes control of an opponent's monster, on the
// field or off it in the Graveyard. Like the rest of this file, this is a
// structural relocation only (no owner/controller split exists here); the
// acting player is trusted to only do this because a card effect says so,
// same as every other manual action.
const TAKE_CONTROL_SRC_ZONES = new Set(['monster', 'graveyard']);
function takeControl(game, fromSeat, toSeat, loc, destSlot) {
  if (!TAKE_CONTROL_SRC_ZONES.has(loc.zone)) return { error: 'bad_source_zone' };
  if (!Number.isInteger(destSlot) || destSlot < 0 || destSlot >= MONSTER_SLOTS)
    return { error: 'bad_slot' };
  const fromBoard = game.players[fromSeat];
  const toBoard   = game.players[toSeat];
  if (!fromBoard || !toBoard) return { error: 'bad_seat' };
  // Common rule: control of a monster in Maximum Mode cannot change.
  if ((maxUnit(fromBoard) || []).includes(loc.card)) return { error: 'maximum_no_control' };
  if (toBoard.monster[destSlot]) return { error: 'slot_occupied' };
  const card = removeAt(fromBoard, loc);
  toBoard.monster[destSlot] = card;
  normalizeMaxUnit(toBoard);
  return { ok: true };
}

module.exports = {
  STARTING_LP, MONSTER_SLOTS, SPELLTRAP_SLOTS, FIELD_SLOTS, MAX_DECK, MAX_EXTRA_DECK, MAX_DRAW,
  PILE_ZONES, SLOT_ZONES, ALL_ZONES, MAX_FLAGS, CENTRE, maxUnit,
  createGame, createBoard, nextIid, pushLog, makeInstance,
  locate, removeAt, loadDeck, loadExtraDeck, shuffle, draw, move, takeControl,
};
