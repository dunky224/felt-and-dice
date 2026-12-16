import { describe, expect, it } from "vitest";
import { CryptoRandom, type RandomSource } from "../src/rng/index.js";
import { arcadeInfo, CATALOGUE, getGame, orbitWinOutcomes, ORBIT_MAX_BPS, ORBIT_MIN_BPS, playArcade } from "../src/games/arcade/index.js";

// mulberry32: a small, well-mixed deterministic generator for tests.
const seeded = (seed: number): RandomSource => {
  let a = seed >>> 0;
  return { nextUint32: () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return (t ^ (t >>> 14)) >>> 0; } };
};

describe("arcade catalogue", () => {
  it("has exactly 50 games with unique ids and names", () => {
    expect(CATALOGUE).toHaveLength(50);
    expect(new Set(CATALOGUE.map((g) => g.id)).size).toBe(50);
    expect(new Set(CATALOGUE.map((g) => g.name)).size).toBe(50);
  });
  it("covers all four mechanics", () => {
    expect(new Set(CATALOGUE.map((g) => g.mechanic))).toEqual(new Set(["wheel", "reels", "tiles", "orbit"]));
  });
  it("never names a Stake original", () => {
    const banned = ["plinko", "mines", "dice", "limbo", "crash", "keno", "hilo", "stake", "slide"];
    for (const g of CATALOGUE) for (const b of banned) expect(g.name.toLowerCase()).not.toContain(b);
  });
  it("every game's exact RTP is at most its target and within 1.5 points of it", () => {
    for (const i of arcadeInfo()) {
      const rtp = i.exactRtp.num / i.exactRtp.den;
      expect(rtp, i.id).toBeLessThanOrEqual(i.rtpBps / 10_000 + 1e-12);
      expect(rtp, i.id).toBeGreaterThan(i.rtpBps / 10_000 - 0.015);
      expect(rtp, i.id).toBeLessThan(0.99);
    }
  });
  it("every table game can pay at least 4x and wins sometimes", () => {
    for (const i of arcadeInfo()) {
      if (i.slots) { expect(Math.max(...i.slots), i.id).toBeGreaterThanOrEqual(40_000); expect(i.slots.some((s) => s > 0)).toBe(true); }
      if (i.reels) expect(Math.max(...i.reels.map((r) => r.tripleBps)), i.id).toBeGreaterThanOrEqual(40_000);
    }
  });
});

describe("arcade play", () => {
  it("is deterministic for a fixed random source", () => {
    for (const g of CATALOGUE) {
      const params = g.mechanic === "tiles" ? { pick: 1 } : g.mechanic === "orbit" ? { targetBps: 20_000 } : {};
      expect(playArcade(g.id, params, seeded(7))).toEqual(playArcade(g.id, params, seeded(7)));
    }
  });
  it("simulated RTP matches exact RTP for every non-orbit game", () => {
    const ROUNDS = 40_000;
    for (const g of CATALOGUE.filter((x) => x.mechanic !== "orbit")) {
      const exact = arcadeInfo().find((i) => i.id === g.id)!;
      const rng = seeded(g.id.length * 977);
      let total = 0, sq = 0;
      for (let i = 0; i < ROUNDS; i++) {
        const m = playArcade(g.id, g.mechanic === "tiles" ? { pick: i % 3 } : {}, rng).multiplierBps / 10_000;
        total += m; sq += m * m;
      }
      const mean = total / ROUNDS, sd = Math.sqrt(sq / ROUNDS - mean * mean);
      expect(Math.abs(mean - exact.exactRtp.num / exact.exactRtp.den), g.id).toBeLessThan((5 * sd) / Math.sqrt(ROUNDS));
    }
  });
  it("orbit win chance never lets RTP exceed target at any target", () => {
    for (const g of CATALOGUE.filter((x) => x.mechanic === "orbit")) {
      for (let t = ORBIT_MIN_BPS; t <= ORBIT_MAX_BPS; t += 137) expect((orbitWinOutcomes(g.rtpBps, t) * t) / 1_000_000 / 10_000).toBeLessThanOrEqual(g.rtpBps / 10_000);
    }
  });
  it("tiles reveal a board holding the same multiset every time, and pay the picked tile", () => {
    const g = getGame("gem-rush")!;
    const base = [...arcadeInfo().find((i) => i.id === g.id)!.slots!].sort((a, b) => a - b);
    const rng = new CryptoRandom();
    for (let i = 0; i < 50; i++) {
      const r = playArcade(g.id, { pick: i % 9 }, rng);
      const board = r.outcome.board as number[];
      expect([...board].sort((a, b) => a - b)).toEqual(base);
      expect(r.multiplierBps).toBe(board[i % 9]);
    }
  });
  it("rejects bad parameters", () => {
    const rng = new CryptoRandom();
    expect(() => playArcade("gem-rush", { pick: 9 }, rng)).toThrow();
    expect(() => playArcade("gem-rush", {}, rng)).toThrow();
    expect(() => playArcade("comet-chase", { targetBps: 10_000 }, rng)).toThrow();
    expect(() => playArcade("comet-chase", { targetBps: 20_000.5 }, rng)).toThrow();
    expect(() => playArcade("nope", {}, rng)).toThrow();
  });
});
