import { describe, expect, it } from "vitest";
import { CryptoRandom, type RandomSource } from "../src/rng/index.js";
import { type Card, handTotal, isBlackjack } from "../src/games/cards.js";
import { DEFAULT_RULES, applyAction, dealFromShoe, dealRound, legalActions, publicView, totalPayout, totalStaked, type BlackjackAction, type BlackjackRound } from "../src/games/blackjack.js";
import { basicStrategy, simulateBlackjack } from "../src/sim.js";

const c = (rank: Card["rank"], suit: Card["suit"] = "S"): Card => ({ rank, suit });

describe("hand totals", () => {
  it("counts aces as 11 when it does not bust", () => {
    expect(handTotal([c(1), c(6)])).toEqual({ total: 17, soft: true });
    expect(handTotal([c(1), c(6), c(10)])).toEqual({ total: 17, soft: false });
    expect(handTotal([c(1), c(1), c(9)])).toEqual({ total: 21, soft: true });
    expect(handTotal([c(13), c(12), c(5)]).total).toBe(25);
  });
  it("recognises only two-card 21 as blackjack", () => {
    expect(isBlackjack([c(1), c(13)])).toBe(true);
    expect(isBlackjack([c(7), c(7), c(7)])).toBe(false);
  });
});

/** Deal order: player, dealer, player, dealer, then draws; padded so the shoe never runs out. */
function rigged(codes: number[], stake = 100): BlackjackRound {
  return dealFromShoe([...codes, ...Array.from({ length: 300 }, (_, i) => (i * 7) % 52)], stake);
}
// code = suit*13 + (rank-1). Spades: A=0, 2=1 ... 10=9, J=10, Q=11, K=12.
const A = 0, N2 = 1, N5 = 4, N6 = 5, N7 = 6, N8 = 7, N9 = 8, T = 9, K = 12;

function play(codes: number[], actions: BlackjackAction[], stake = 100) {
  let r = rigged(codes, stake);
  let extra = 0;
  for (const a of actions) { const res = applyAction(r, a); r = res.round; extra += res.extraStake; }
  return { r, extra };
}

describe("blackjack rules", () => {
  it("a normal win pays 1:1 (returns 2x stake)", () => {
    // player T+9=19, dealer T+7=17
    const { r } = play([T, T, N9, N7], ["stand"]);
    expect(r.hands[0]).toMatchObject({ outcome: "win", payout: 200 });
  });
  it("a tie pushes", () => {
    const { r } = play([T, T, N8, N8], ["stand"]);
    expect(r.hands[0]).toMatchObject({ outcome: "push", payout: 100 });
  });
  it("busting loses immediately and the dealer does not draw", () => {
    const { r } = play([T, N9, N6, N7, K], ["hit"]);
    expect(r.hands[0]).toMatchObject({ outcome: "bust", payout: 0 });
    expect(r.dealer).toHaveLength(2);
  });
  it("dealer stands on soft 17", () => {
    // dealer A+6 soft 17 stays; player T+8=18 wins
    const { r } = play([T, A, N8, N6], ["stand"]);
    expect(r.dealer).toHaveLength(2);
    expect(r.hands[0]?.outcome).toBe("win");
  });
  it("dealer draws to 17 and can bust", () => {
    // dealer 6+T =16, draws K -> bust
    const { r } = play([T, N6, N8, T, K], ["stand"]);
    expect(r.dealer.length).toBe(3);
    expect(r.hands[0]?.outcome).toBe("win");
  });
  it("player blackjack pays 3:2 and ends the round on the deal", () => {
    const r = rigged([A, N7, K, N8]);
    expect(r.phase).toBe("settled");
    expect(r.hands[0]).toMatchObject({ outcome: "blackjack", payout: 250 });
  });
  it("dealer blackjack beats a normal 20, and two blackjacks push", () => {
    expect(rigged([K, A, K, K]).hands[0]).toMatchObject({ outcome: "lose", payout: 0 });
    expect(rigged([A, A, K, K]).hands[0]).toMatchObject({ outcome: "push", payout: 100 });
  });
  it("doubling takes one card, doubles the stake and reports the extra chips", () => {
    // player 5+6=11, dealer T+7=17, double draws T -> 21 wins
    const { r, extra } = play([N5, T, N6, N7, T], ["double"]);
    expect(extra).toBe(100);
    expect(r.hands[0]).toMatchObject({ doubled: true, stake: 200, outcome: "win", payout: 400 });
    expect(r.hands[0]?.cards).toHaveLength(3);
  });
  it("cannot double or split after hitting", () => {
    let r = rigged([N2, T, N2, N7, N2]);
    r = applyAction(r, "hit").round;
    expect(legalActions(r)).toEqual(["hit", "stand"]);
    expect(() => applyAction(r, "double")).toThrow();
  });
  it("split makes two hands, charges a second stake and plays each in turn", () => {
    // player 8,8 vs dealer T+7. left gets T (18), right gets 9 (17)
    const { r, extra } = play([N8, T, N8, N7, T, N9], ["split", "stand", "stand"]);
    expect(extra).toBe(100);
    expect(r.hands).toHaveLength(2);
    expect(totalStaked(r)).toBe(200);
    expect(r.hands[0]?.outcome).toBe("win");
    expect(r.hands[1]?.outcome).toBe("push");
    expect(totalPayout(r)).toBe(300);
  });
  it("split aces get one card each and are not blackjack", () => {
    const { r } = play([A, T, A, N7, K, T], ["split"]);
    expect(r.phase).toBe("settled");
    expect(r.hands.every((h) => h.cards.length === 2)).toBe(true);
    expect(r.hands.map((h) => h.outcome)).toEqual(["win", "win"]); // 21 vs 17, paid 1:1
    expect(r.hands.map((h) => h.payout)).toEqual([200, 200]);
  });
  it("limits splits to four hands", () => {
    // keep drawing 8s: 8,8 vs T,7 then 8,8,8...
    let r = rigged([N8, T, N8, N7, N8, N8, N8, N8, N8, N8]);
    for (let i = 0; i < 3; i++) r = applyAction(r, "split").round;
    expect(r.hands).toHaveLength(4);
    expect(legalActions(r)).not.toContain("split");
  });
  it("a hidden hole card is never in the public view mid-round", () => {
    const r = rigged([T, K, N7, N7]);
    const v = publicView(r);
    expect(v.dealer.cards).toHaveLength(1);
    expect(v.dealer.hiddenCards).toBe(1);
    expect(v.dealer.total).toBeNull();
    expect(JSON.stringify(v)).not.toContain("shoe");
  });
  it("rejects actions on a settled round", () => {
    const { r } = play([T, T, N9, N7], ["stand"]);
    expect(() => applyAction(r, "hit")).toThrow();
    expect(legalActions(r)).toEqual([]);
  });
  it("does not mutate the previous round state", () => {
    const r = rigged([N5, T, N6, N7, T]);
    const before = JSON.stringify(r);
    applyAction(r, "hit");
    expect(JSON.stringify(r)).toBe(before);
  });
});

describe("dealRound naturals", () => {
  const rngFor = (): RandomSource => new CryptoRandom();
  it("settles naturals on the deal across many rounds with consistent payouts", () => {
    const rng = rngFor();
    let seenPlayerBj = 0, seenPush = 0;
    for (let i = 0; i < 20_000; i++) {
      const r = dealRound(100, rng);
      const h = r.hands[0]!;
      if (r.phase === "settled" && h.outcome === "blackjack") { seenPlayerBj++; expect(h.payout).toBe(250); }
      if (r.phase === "settled" && h.outcome === "push") seenPush++;
      if (r.phase === "settled") expect(isBlackjack(h.cards) || isBlackjack(r.dealer)).toBe(true);
    }
    expect(seenPlayerBj).toBeGreaterThan(400); // ~4.7% of rounds
    expect(seenPush).toBeGreaterThan(0);
  });
  it("a 6-deck shoe holds 312 cards: 24 of each rank", () => {
    const r = dealRound(100, new CryptoRandom());
    const counts = new Map<number, number>();
    for (const code of r.shoe) { const rank = (code % 13) + 1; counts.set(rank, (counts.get(rank) ?? 0) + 1); }
    expect(r.shoe).toHaveLength(312);
    for (const n of counts.values()) expect(n).toBe(24);
  });
});

describe("blackjack RTP", () => {
  it("basic strategy returns between 98.5% and 100.5% (6 decks, S17, DAS, 3:2)", () => {
    const res = simulateBlackjack(new CryptoRandom(), 400_000, basicStrategy);
    expect(res.rtp).toBeGreaterThan(0.985);
    expect(res.rtp).toBeLessThan(1.005);
  }, 60_000);
});
