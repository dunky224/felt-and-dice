import { describe, expect, it } from "vitest";
import { createServerSeed } from "../src/fairness/index.js";
import { DICE_MAX_WIN, DICE_MIN_WIN, diceExactRtp, diceMultiplierBps, parseDiceParams, playDice } from "../src/games/originals/dice.js";
import { curveFromUint32, curveSurvivalCount, limboExactRtp, parseLimboParams, playLimbo } from "../src/games/originals/limbo.js";
import { payoutFor, playInstant } from "../src/games/originals/index.js";
import { simulateInstant } from "../src/sim/originals.js";

const fixed = (...v: number[]) => ({ nextUint32: () => v.shift()! });
const ratio = (r: { num: bigint; den: bigint }) => Number((r.num * 1_000_000_000n) / r.den) / 1e9;
const ROUNDS = 1_000_000;

describe("dice", () => {
  it("never pays more than 99% and never less than 98.9% at any legal target", () => {
    for (let t = 1; t < 10_000; t++) {
      for (const direction of ["under", "over"] as const) {
        let p;
        try { p = parseDiceParams({ target: t, direction }); } catch { continue; }
        const r = diceExactRtp(p);
        expect(r.num * 100n <= r.den * 99n, `${direction} ${t}`).toBe(true);
        expect(ratio(r)).toBeGreaterThan(0.989);
      }
    }
  });

  it("applies the win rule at the boundary and pays the published multiplier", () => {
    const under = parseDiceParams({ target: 5000, direction: "under" });
    expect(diceMultiplierBps(under)).toBe(19_800n);
    expect(playDice(under, fixed(4999)).outcome).toEqual({ roll: 4999, win: true });
    expect(playDice(under, fixed(5000)).outcome).toEqual({ roll: 5000, win: false });
    const over = parseDiceParams({ target: 5000, direction: "over" });
    expect(playDice(over, fixed(5000)).outcome.win).toBe(true);
    expect(playDice(over, fixed(4999)).multiplierBps).toBe(0n);
  });

  it("rejects out-of-range bets", () => {
    for (const bad of [{ target: 99, direction: "under" }, { target: 9801, direction: "under" }, { target: 50.5, direction: "under" }, { target: 5000, direction: "sideways" }, null]) {
      expect(() => parseDiceParams(bad)).toThrow();
    }
    expect(parseDiceParams({ target: DICE_MIN_WIN, direction: "under" }).target).toBe(100);
    expect(parseDiceParams({ target: DICE_MAX_WIN, direction: "under" }).target).toBe(9800);
  });
});

describe("limbo curve", () => {
  it("survival count matches the curve exactly at the boundary for many targets", () => {
    for (const t of [101, 150, 199, 200, 250, 1000, 9_999, 123_457, 1_000_000, 100_000_000]) {
      const count = curveSurvivalCount(t);
      const u0 = Number(0x1_0000_0000n - count);
      expect(curveFromUint32(u0) >= BigInt(t), `t=${t} at boundary`).toBe(true);
      expect(curveFromUint32(u0 - 1) < BigInt(t), `t=${t} below boundary`).toBe(true);
    }
  });

  it("returns ≤ 99% and > 98.99% at every target", () => {
    for (const t of [101, 102, 110, 133, 200, 333, 1000, 10_000, 1_000_000, 100_000_000]) {
      const r = limboExactRtp({ target: t });
      expect(r.num * 100n <= r.den * 99n).toBe(true);
      expect(ratio(r)).toBeGreaterThan(0.9899);
    }
  });

  it("busts at 1.00x on about 1.98% of rounds and caps at 1,000,000x", () => {
    const bust = 1 - Number(curveSurvivalCount(101)) / 2 ** 32;
    expect(bust).toBeCloseTo(0.0198, 4);
    expect(curveFromUint32(0)).toBe(100n);
    expect(curveFromUint32(0xffffffff)).toBe(100_000_000n);
    expect(playLimbo(parseLimboParams({ target: 200 }), fixed(0xffffffff)).outcome).toEqual({ result: 100_000_000, win: true });
  });

  it("pays the target, rounded down in minor units", () => {
    const r = playInstant("limbo", { target: 333 }, fixed(0xfffffff0));
    expect(r.multiplierBps).toBe(33_300n);
    expect(payoutFor(7n, r.multiplierBps)).toBe(23n); // 7 × 3.33 = 23.31
  });
});

describe(`RTP simulation (${ROUNDS.toLocaleString()} rounds each, real HMAC stream)`, () => {
  const cases: [("dice" | "limbo"), Record<string, unknown>, () => number][] = [
    ["dice", { target: 5000, direction: "under" }, () => ratio(diceExactRtp(parseDiceParams({ target: 5000, direction: "under" })))],
    ["dice", { target: 100, direction: "under" }, () => ratio(diceExactRtp(parseDiceParams({ target: 100, direction: "under" })))],
    ["dice", { target: 200, direction: "over" }, () => ratio(diceExactRtp(parseDiceParams({ target: 200, direction: "over" })))],
    ["limbo", { target: 200 }, () => ratio(limboExactRtp({ target: 200 }))],
    ["limbo", { target: 1000 }, () => ratio(limboExactRtp({ target: 1000 }))],
  ];
  for (const [game, params, exact] of cases) {
    it(`${game} ${JSON.stringify(params)} is within 4σ of exact`, () => {
      const r = simulateInstant(game, params, ROUNDS, createServerSeed());
      expect(Math.abs(r.rtp - exact()), `sim ${r.rtp} vs exact ${exact()} (σ ${r.stdError})`).toBeLessThan(4 * r.stdError);
    }, 120_000);
  }
});
