import { describe, expect, it } from "vitest";
import { CryptoRandom } from "../src/rng/index.js";
import { DICE_OUTCOMES, diceMultiplierBps, diceTheoreticalRtp, formatRoll, isDiceWin, playDice, settleDice, validateDiceBet, winningOutcomes } from "../src/games/dice.js";

describe("dice rules", () => {
  it("under 50.00 wins on 0..4999 only", () => {
    const bet = { stake: 100, target: 5000, direction: "under" as const };
    expect(settleDice(bet, 4999).win).toBe(true);
    expect(settleDice(bet, 5000).win).toBe(false);
    expect(settleDice(bet, 0).win).toBe(true);
  });
  it("over 50.00 wins on 5000..9999 only", () => {
    const bet = { stake: 100, target: 5000, direction: "over" as const };
    expect(settleDice(bet, 5000).win).toBe(true);
    expect(settleDice(bet, 4999).win).toBe(false);
    expect(settleDice(bet, 9999).win).toBe(true);
  });
  it("pays 1.98x at 50% and returns stake in the payout", () => {
    const r = settleDice({ stake: 100, target: 5000, direction: "under" }, 10);
    expect(r.multiplierBps).toBe(19_800);
    expect(r.payout).toBe(198);
  });
  it("pays nothing on a loss", () => {
    expect(settleDice({ stake: 100, target: 5000, direction: "under" }, 9000).payout).toBe(0);
  });
  it("win counts for under and over are complementary", () => {
    expect(winningOutcomes({ target: 2500, direction: "under" }) + winningOutcomes({ target: 2500, direction: "over" })).toBe(DICE_OUTCOMES);
  });
  it("exact RTP never exceeds 99% for any legal target", () => {
    for (let target = 1; target < DICE_OUTCOMES; target++) {
      for (const direction of ["under", "over"] as const) {
        const w = winningOutcomes({ target, direction });
        if (w < 100 || w > 9800) continue;
        const rtp = diceTheoreticalRtp({ target, direction });
        expect(rtp).toBeLessThanOrEqual(0.99 + 1e-12);
        expect(rtp).toBeGreaterThan(0.9899);
      }
    }
  });
  it("rejects illegal bets", () => {
    expect(() => validateDiceBet({ stake: 0, target: 5000, direction: "under" })).toThrow();
    expect(() => validateDiceBet({ stake: 1.5, target: 5000, direction: "under" })).toThrow();
    expect(() => validateDiceBet({ stake: 10, target: 0, direction: "under" })).toThrow();
    expect(() => validateDiceBet({ stake: 10, target: 50, direction: "under" })).toThrow(); // 0.5% chance, below 1%
    expect(() => validateDiceBet({ stake: 10, target: 9900, direction: "under" })).toThrow(); // 99% chance, above 98%
  });
  it("multiplier at 98% win chance is slightly above 1x", () => {
    expect(diceMultiplierBps({ target: 9800, direction: "under" })).toBe(10_102);
  });
  it("isDiceWin agrees with settleDice", () => {
    const bet = { stake: 10, target: 3000, direction: "over" as const };
    for (const roll of [0, 2999, 3000, 9999]) expect(settleDice(bet, roll).win).toBe(isDiceWin(bet, roll));
  });
  it("formats rolls like 07.05", () => {
    expect(formatRoll(705)).toBe("07.05");
    expect(formatRoll(9999)).toBe("99.99");
  });
  it("simulated RTP is within 2% of 99% over a million 50% bets", () => {
    const rng = new CryptoRandom();
    const bet = { stake: 1000, target: 5000, direction: "under" as const };
    let paid = 0; const n = 1_000_000;
    for (let i = 0; i < n; i++) paid += playDice(bet, rng).payout;
    expect(paid / (n * 1000)).toBeGreaterThan(0.97);
    expect(paid / (n * 1000)).toBeLessThan(1.01);
  });
});
