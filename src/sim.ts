/** Monte Carlo helpers used for the published RTP figures. Not used at play time. */
import { type BlackjackAction, type BlackjackRound, applyAction, dealRound, legalActions, activeHand, totalPayout, totalStaked } from "./games/blackjack.js";
import { handTotal, pointValue } from "./games/cards.js";
import type { RandomSource } from "./rng/index.js";

export type Strategy = (round: BlackjackRound) => BlackjackAction;

function upValue(round: BlackjackRound): number {
  const up = round.dealer[0]!;
  return up.rank === 1 ? 11 : pointValue(up);
}

/** Basic strategy for 6 decks, dealer stands on soft 17, double after split. */
export const basicStrategy: Strategy = (round) => {
  const h = activeHand(round)!;
  const legal = legalActions(round);
  const up = upValue(round);
  const can = (a: BlackjackAction) => legal.includes(a);
  const dbl = (fallback: BlackjackAction): BlackjackAction => (can("double") ? "double" : fallback);

  if (h.cards.length === 2 && can("split")) {
    const v = pointValue(h.cards[0]!) === 10 ? 10 : h.cards[0]!.rank === 1 ? 11 : h.cards[0]!.rank;
    const split =
      v === 11 || v === 8 ? true :
      v === 9 ? [2, 3, 4, 5, 6, 8, 9].includes(up) :
      v === 7 ? up >= 2 && up <= 7 :
      v === 6 ? up >= 2 && up <= 6 :
      v === 4 ? up === 5 || up === 6 :
      v === 3 || v === 2 ? up >= 2 && up <= 7 : false;
    if (split) return "split";
  }
  const { total, soft } = handTotal(h.cards);
  if (soft) {
    if (total >= 19) return "stand";
    if (total === 18) {
      if (up >= 3 && up <= 6) return dbl("stand");
      return up === 2 || up === 7 || up === 8 ? "stand" : "hit";
    }
    if (total === 17) return up >= 3 && up <= 6 ? dbl("hit") : "hit";
    if (total === 15 || total === 16) return up >= 4 && up <= 6 ? dbl("hit") : "hit";
    return up === 5 || up === 6 ? dbl("hit") : "hit";
  }
  if (total >= 17) return "stand";
  if (total >= 13) return up <= 6 ? "stand" : "hit";
  if (total === 12) return up >= 4 && up <= 6 ? "stand" : "hit";
  if (total === 11) return dbl("hit");
  if (total === 10) return up <= 9 ? dbl("hit") : "hit";
  if (total === 9) return up >= 3 && up <= 6 ? dbl("hit") : "hit";
  return "hit";
};

/** Play like the dealer: hit to 17, never split or double. */
export const mimicDealer: Strategy = (round) => (handTotal(activeHand(round)!.cards).total < 17 ? "hit" : "stand");

/** Large enough that 3:2 payouts never round. */
const UNIT = 100;

export interface SimResult {
  rounds: number;
  rtp: number;
  /** Half-width of the 95% confidence interval on rtp. */
  ci95: number;
}

export function simulateBlackjack(rng: RandomSource, rounds: number, strategy: Strategy = basicStrategy): SimResult {
  let sumNet = 0;
  let sumNetSq = 0;
  for (let i = 0; i < rounds; i++) {
    let r = dealRound(UNIT, rng);
    while (r.phase === "player") r = applyAction(r, strategy(r)).round;
    const net = (totalPayout(r) - totalStaked(r)) / UNIT; // per initial bet
    sumNet += net;
    sumNetSq += net * net;
  }
  const meanNet = sumNet / rounds;
  const variance = sumNetSq / rounds - meanNet * meanNet;
  return { rounds, rtp: 1 + meanNet, ci95: (1.96 * Math.sqrt(variance / rounds)) };
}
