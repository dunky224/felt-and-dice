/**
 * Blackjack rules as pure functions over a serialisable round state.
 *
 * House rules (default): 6 decks shuffled fresh every round, dealer stands on
 * soft 17, dealer peeks for blackjack, blackjack pays 3:2, double on any first
 * two cards, double after split, split up to 4 hands, split aces get one card
 * each and cannot be re-split. No insurance, no surrender, no side bets.
 *
 * The server keeps the full round (including the shuffled shoe) and sends
 * clients only `publicView(round)`. Every action returns the extra stake it
 * needs (double, split) so the caller can debit the chip ledger first.
 */
import { type RandomSource, randomInt } from "../rng/index.js";
import { type Card, type Rank, type Suit, handTotal, isBlackjack, pointValue } from "./cards.js";
import { assertChipAmount } from "./chips.js";

export interface BlackjackRules {
  decks: number;
  dealerHitsSoft17: boolean;
  /** Blackjack pays numerator:denominator, e.g. 3:2. */
  blackjackPays: { numerator: number; denominator: number };
  doubleAfterSplit: boolean;
  maxHands: number;
  resplitAces: boolean;
  hitSplitAces: boolean;
}

export const DEFAULT_RULES: Readonly<BlackjackRules> = Object.freeze({
  decks: 6,
  dealerHitsSoft17: false,
  blackjackPays: Object.freeze({ numerator: 3, denominator: 2 }),
  doubleAfterSplit: true,
  maxHands: 4,
  resplitAces: false,
  hitSplitAces: false,
});

export type BlackjackAction = "hit" | "stand" | "double" | "split";
export type HandOutcome = "blackjack" | "win" | "push" | "lose" | "bust";

export interface PlayerHand {
  cards: Card[];
  stake: number;
  doubled: boolean;
  fromSplit: boolean;
  splitAces: boolean;
  done: boolean;
  outcome?: HandOutcome;
  /** Chips returned for this hand, including the stake. Set at settlement. */
  payout?: number;
}

export interface BlackjackRound {
  rules: BlackjackRules;
  /** Shuffled card codes (0..51 repeated per deck). Secret while the round is live. */
  shoe: readonly number[];
  /** Index of the next card to draw from `shoe`. */
  next: number;
  dealer: Card[];
  hands: PlayerHand[];
  /** Index of the hand being played; -1 once the player's turn is over. */
  active: number;
  phase: "player" | "settled";
}

const SUITS: readonly Suit[] = ["S", "H", "D", "C"];

function cardFromCode(code: number): Card {
  const c = code % 52;
  return { rank: ((c % 13) + 1) as Rank, suit: SUITS[Math.floor(c / 13)] as Suit };
}

function shuffledShoe(rng: RandomSource, decks: number): number[] {
  const n = decks * 52;
  const shoe = new Array<number>(n);
  for (let i = 0; i < n; i++) shoe[i] = i;
  for (let i = n - 1; i > 0; i--) {
    const j = randomInt(rng, i + 1);
    const t = shoe[i] as number;
    shoe[i] = shoe[j] as number;
    shoe[j] = t;
  }
  return shoe;
}

/** Mutable working copy; the shoe array itself is shared and never written. */
function cloneRound(r: BlackjackRound): BlackjackRound {
  return {
    ...r,
    dealer: [...r.dealer],
    hands: r.hands.map((h) => ({ ...h, cards: [...h.cards] })),
  };
}

function draw(r: BlackjackRound): Card {
  const code = r.shoe[r.next];
  if (code === undefined) throw new Error("shoe exhausted");
  r.next += 1;
  return cardFromCode(code);
}

function validateRules(rules: BlackjackRules): void {
  if (!Number.isInteger(rules.decks) || rules.decks < 1 || rules.decks > 8) throw new RangeError("decks must be 1-8");
  if (!Number.isInteger(rules.maxHands) || rules.maxHands < 1 || rules.maxHands > 4) throw new RangeError("maxHands must be 1-4");
}

/** Start a round: shuffle a fresh shoe and deal player, dealer, player, dealer. */
export function dealRound(stake: number, rng: RandomSource, rules: BlackjackRules = DEFAULT_RULES): BlackjackRound {
  validateRules(rules);
  return dealFromShoe(shuffledShoe(rng, rules.decks), stake, rules);
}

/**
 * Deal from an explicit shoe (card codes: suit * 13 + rank - 1). Used by
 * dealRound, and by tests that need a known sequence of cards.
 */
export function dealFromShoe(shoe: readonly number[], stake: number, rules: BlackjackRules = DEFAULT_RULES): BlackjackRound {
  assertChipAmount(stake, "stake");
  validateRules(rules);
  const r: BlackjackRound = {
    rules,
    shoe,
    next: 0,
    dealer: [],
    hands: [{ cards: [], stake, doubled: false, fromSplit: false, splitAces: false, done: false }],
    active: 0,
    phase: "player",
  };
  const hand = r.hands[0] as PlayerHand;
  hand.cards.push(draw(r));
  r.dealer.push(draw(r));
  hand.cards.push(draw(r));
  r.dealer.push(draw(r));

  // Dealer peeks for blackjack; either natural ends the round immediately.
  if (isBlackjack(r.dealer) || isBlackjack(hand.cards)) {
    hand.done = true;
    r.active = -1;
    settle(r);
  }
  return r;
}

export function activeHand(r: BlackjackRound): PlayerHand | undefined {
  return r.phase === "player" && r.active >= 0 ? r.hands[r.active] : undefined;
}

export function legalActions(r: BlackjackRound): BlackjackAction[] {
  const h = activeHand(r);
  if (!h || h.done) return [];
  const actions: BlackjackAction[] = ["hit", "stand"];
  if (h.cards.length === 2) {
    if (!h.fromSplit || r.rules.doubleAfterSplit) actions.push("double");
    const [a, b] = h.cards as [Card, Card];
    const isPair = pointValue(a) === pointValue(b);
    const acesBlocked = h.splitAces && !r.rules.resplitAces;
    if (isPair && r.hands.length < r.rules.maxHands && !acesBlocked) actions.push("split");
  }
  return actions;
}

export interface ActionResult {
  round: BlackjackRound;
  /** Additional chips the player must stake for this action (double/split), else 0. */
  extraStake: number;
}

/** Apply a player action. Returns a new round; the input is not modified. */
export function applyAction(round: BlackjackRound, action: BlackjackAction): ActionResult {
  if (!legalActions(round).includes(action)) {
    throw new Error(`illegal action '${action}'`);
  }
  const r = cloneRound(round);
  const h = r.hands[r.active] as PlayerHand;
  let extraStake = 0;

  switch (action) {
    case "hit": {
      h.cards.push(draw(r));
      if (handTotal(h.cards).total >= 21) h.done = true;
      break;
    }
    case "stand":
      h.done = true;
      break;
    case "double": {
      extraStake = h.stake;
      h.stake *= 2;
      h.doubled = true;
      h.cards.push(draw(r));
      h.done = true;
      break;
    }
    case "split": {
      extraStake = h.stake;
      const [first, second] = h.cards as [Card, Card];
      const aces = first.rank === 1;
      const left: PlayerHand = { cards: [first], stake: h.stake, doubled: false, fromSplit: true, splitAces: aces, done: false };
      const right: PlayerHand = { cards: [second], stake: h.stake, doubled: false, fromSplit: true, splitAces: aces, done: false };
      r.hands.splice(r.active, 1, left, right);
      // The left hand gets its second card now; the right hand when it becomes active.
      receiveSecondCard(r, left);
      if (aces) receiveSecondCard(r, right);
      break;
    }
  }
  advance(r);
  return { round: r, extraStake };
}

function receiveSecondCard(r: BlackjackRound, h: PlayerHand): void {
  h.cards.push(draw(r));
  const total = handTotal(h.cards).total;
  if (total === 21) h.done = true;
  if (h.splitAces && !r.rules.hitSplitAces) {
    // Split aces take one card only, unless that card makes another pair and re-splitting is allowed.
    const canResplit = r.rules.resplitAces && h.cards[1]?.rank === 1 && r.hands.length < r.rules.maxHands;
    if (!canResplit) h.done = true;
  }
}

function advance(r: BlackjackRound): void {
  while (r.active < r.hands.length) {
    const h = r.hands[r.active] as PlayerHand;
    if (h.cards.length === 1) receiveSecondCard(r, h);
    if (!h.done) return;
    r.active += 1;
  }
  r.active = -1;
  playDealer(r);
  settle(r);
}

function dealerShouldHit(r: BlackjackRound): boolean {
  const { total, soft } = handTotal(r.dealer);
  if (total < 17) return true;
  return total === 17 && soft && r.rules.dealerHitsSoft17;
}

function playDealer(r: BlackjackRound): void {
  const anyLive = r.hands.some((h) => handTotal(h.cards).total <= 21);
  if (!anyLive) return;
  while (dealerShouldHit(r)) r.dealer.push(draw(r));
}

function settle(r: BlackjackRound): void {
  const dealerBj = isBlackjack(r.dealer);
  const dealerTotal = handTotal(r.dealer).total;
  const { numerator, denominator } = r.rules.blackjackPays;
  const naturalPossible = r.hands.length === 1;

  for (const h of r.hands) {
    const total = handTotal(h.cards).total;
    const playerBj = naturalPossible && !h.fromSplit && isBlackjack(h.cards);
    let outcome: HandOutcome;
    let payout: number;
    if (playerBj && dealerBj) [outcome, payout] = ["push", h.stake];
    else if (playerBj) [outcome, payout] = ["blackjack", h.stake + Math.floor((h.stake * numerator) / denominator)];
    else if (dealerBj) [outcome, payout] = ["lose", 0];
    else if (total > 21) [outcome, payout] = ["bust", 0];
    else if (dealerTotal > 21 || total > dealerTotal) [outcome, payout] = ["win", h.stake * 2];
    else if (total === dealerTotal) [outcome, payout] = ["push", h.stake];
    else [outcome, payout] = ["lose", 0];
    h.outcome = outcome;
    h.payout = payout;
    h.done = true;
  }
  r.phase = "settled";
}

export function totalStaked(r: BlackjackRound): number {
  return r.hands.reduce((s, h) => s + h.stake, 0);
}

export function totalPayout(r: BlackjackRound): number {
  if (r.phase !== "settled") throw new Error("round not settled");
  return r.hands.reduce((s, h) => s + (h.payout ?? 0), 0);
}

export interface PublicHand {
  cards: Card[];
  total: number;
  soft: boolean;
  stake: number;
  doubled: boolean;
  done: boolean;
  outcome?: HandOutcome;
  payout?: number;
}

export interface BlackjackPublicView {
  phase: BlackjackRound["phase"];
  /** While the player is acting, only the dealer's up-card is shown. */
  dealer: { cards: Card[]; hiddenCards: number; total: number | null };
  hands: PublicHand[];
  active: number;
  legalActions: BlackjackAction[];
}

/** What the client is allowed to see. Never includes the shoe or the hole card mid-round. */
export function publicView(r: BlackjackRound): BlackjackPublicView {
  const live = r.phase === "player";
  const dealerCards = live ? r.dealer.slice(0, 1) : [...r.dealer];
  return {
    phase: r.phase,
    dealer: { cards: dealerCards, hiddenCards: live ? r.dealer.length - 1 : 0, total: live ? null : handTotal(r.dealer).total },
    hands: r.hands.map((h) => {
      const t = handTotal(h.cards);
      const v: PublicHand = { cards: [...h.cards], total: t.total, soft: t.soft, stake: h.stake, doubled: h.doubled, done: h.done };
      if (h.outcome !== undefined) v.outcome = h.outcome;
      if (h.payout !== undefined) v.payout = h.payout;
      return v;
    }),
    active: r.active,
    legalActions: legalActions(r),
  };
}
