'use strict';

// ── Visibility filter (Phase 2) — THE anti-leak boundary ────────────────────
//
// `viewFor(game, seat)` is the ONLY game object ever sent to a client. It walks
// every zone and, for any card the viewer must not see, strips the identity
// fields (cardKey/rarity/imgFile) and replaces them with { hidden:true }.
//
// Invariant (criterion 7): a payload produced here NEVER contains the identity
// of a hidden card — opponent hand, any face-down card, or ANY deck card (order
// + identity stay server-side for both players; only the count is exposed).

// Public form: full identity + board flags.
function pub(card) {
  if (!card) return null;
  return {
    iid:         card.iid,
    cardKey:     card.cardKey,
    rarity:      card.rarity,
    imgFile:     card.imgFile,
    faceDown:    card.faceDown,
    position:    card.position,
    atkOverride: card.atkOverride,
    defOverride: card.defOverride,
    levelOverride: card.levelOverride,
    attrOverride:  card.attrOverride,
    raceOverride:  card.raceOverride,
  };
}

// Hidden form: a placeholder with a stable iid (for DOM keys/animations) but NO
// identity. We expose only board flags that are themselves public (a face-down
// card is visibly face-down to the opponent, and its battle position shows via
// rotation), never the card's name/art.
function hidden(card) {
  if (!card) return null;
  return {
    iid:      card.iid,
    hidden:   true,
    faceDown: card.faceDown,
    position: card.position,
  };
}

// A single slot (monster/spellTrap/field) as seen by a viewer.
//  - empty slot           → null
//  - face-up card         → visible to both
//  - face-down (set) card → identity only to its owner; opponent sees a back
function slotView(card, isOwner) {
  if (!card) return null;
  if (!card.faceDown) return pub(card);
  return isOwner ? pub(card) : hidden(card);
}

function boardView(board, isOwner) {
  return {
    lp:        board.lp,
    maximum:   board.maximum,
    maximumST: board.maximumST,
    // Hand: owner sees identities; opponent sees only backs (count = length).
    handCount: board.hand.length,
    hand:      board.hand.map(c => (isOwner ? pub(c) : hidden(c))),
    // Deck: NEVER expose contents or order to anyone — only the count.
    deckCount: board.deck.length,
    // Extra Deck: private like the main deck — opponent only sees the count.
    extraDeckCount: board.extraDeck.length,
    extraDeck: isOwner ? board.extraDeck.map(pub) : board.extraDeck.map(hidden),
    // Graveyard is a public, face-up pile for both players.
    graveyard: board.graveyard.map(pub),
    monster:   board.monster.map(c => slotView(c, isOwner)),
    spellTrap: board.spellTrap.map(c => slotView(c, isOwner)),
    field:     board.field.map(c => slotView(c, isOwner)),
    monsterMax:   board.monsterMax.map(c => slotView(c, isOwner)),
    spellTrapMax: board.spellTrapMax.map(c => slotView(c, isOwner)),
  };
}

function viewFor(game, seat) {
  const opp = seat === 0 ? 1 : 0;
  return {
    you:        seat,
    turn:       game.turn,
    tossWinner: game.tossWinner,
    youReady:   !!(game._readyMask & (1 << seat)),
    started:    game.started,
    ended:      game.ended,
    winner:     game.winner,
    self:       boardView(game.players[seat], true),
    opp:        boardView(game.players[opp], false),
    log:        game.log.slice(-50),
  };
}

// Vue spectateur : both boards public (isOwner=false) → mains masquées pour les deux.
function spectatorView(game) {
  return {
    you:        'spectator',
    turn:       game.turn,
    tossWinner: game.tossWinner,
    started:    game.started,
    ended:      game.ended,
    winner:     game.winner,
    self:       boardView(game.players[0], false),
    opp:        boardView(game.players[1], false),
    log:        game.log.slice(-50),
  };
}

module.exports = { viewFor, spectatorView, boardView, slotView, pub, hidden };
