import { describe, expect, it } from "vitest";
import { CryptoRandom } from "../src/rng/index.js";
import { cashoutFromElapsedMs, crashPointFromUint52, generateCrashPoint, msToReach, multiplierAtMs, settleCrash } from "../src/games/crash.js";

describe("crash point", () => {
  it("is never below 1.00x", () => {
    expect(crashPointFromUint52(0)).toBe(100);
    for (let h = 0; h < 2 ** 52; h += Math.floor(2 ** 52 / 1000)) expect(crashPointFromUint52(h)).toBeGreaterThanOrEqual(100);
  });
  it("is monotonic in the random input and finite at the top", () => {
    expect(crashPointFromUint52(2 ** 52 - 1)).toBeGreaterThan(crashPointFromUint52(2 ** 51));
    expect(Number.isFinite(crashPointFromUint52(2 ** 52 - 1))).toBe(true);
  });
  it("rejects out-of-range input", () => {
    expect(() => crashPointFromUint52(-1)).toThrow();
    expect(() => crashPointFromUint52(2 ** 52)).toThrow();
  });
  it("matches P(crash >= m) = 0.99/m", () => {
    const rng = new CryptoRandom();
    const n = 400_000;
    const pts = Array.from({ length: n }, () => generateCrashPoint(rng));
    for (const m of [101, 200, 500, 1000]) {
      const p = pts.filter((x) => x >= m).length / n;
      const expected = 0.99 / (m / 100);
      expect(Math.abs(p - expected)).toBeLessThan(5 * Math.sqrt((expected * (1 - expected)) / n));
    }
  });
  it("about 2% of rounds end below 1.01x (so no cash-out can win)", () => {
    const rng = new CryptoRandom(); const n = 400_000;
    let c = 0; for (let i = 0; i < n; i++) if (generateCrashPoint(rng) === 100) c++;
    expect(c / n).toBeGreaterThan(0.018); expect(c / n).toBeLessThan(0.022);
  });
});

describe("crash settlement", () => {
  it("pays stake x cash-out when the round reaches the target", () => {
    expect(settleCrash({ stake: 100, cashoutAt: 250 }, 300)).toMatchObject({ win: true, payout: 250, paidMultiplier: 250 });
  });
  it("cashing out exactly at the crash point wins", () => {
    expect(settleCrash({ stake: 100, cashoutAt: 300 }, 300).win).toBe(true);
  });
  it("loses when the round crashes before the target", () => {
    expect(settleCrash({ stake: 100, cashoutAt: 300 }, 299)).toMatchObject({ win: false, payout: 0 });
  });
  it("loses with no cash-out", () => {
    expect(settleCrash({ stake: 100, cashoutAt: null }, 5000).payout).toBe(0);
  });
  it("rejects bad stakes and targets", () => {
    expect(() => settleCrash({ stake: 0, cashoutAt: 200 }, 300)).toThrow();
    expect(() => settleCrash({ stake: 10, cashoutAt: 100 }, 300)).toThrow();
    expect(() => settleCrash({ stake: 10, cashoutAt: 100_001 }, 300)).toThrow();
  });
  it("every fixed cash-out target returns ~99% in simulation", () => {
    const rng = new CryptoRandom(); const n = 600_000;
    const pts = Array.from({ length: n }, () => generateCrashPoint(rng));
    for (const m of [150, 200, 300]) {
      let paid = 0; for (const p of pts) paid += settleCrash({ stake: 1000, cashoutAt: m }, p).payout;
      expect(paid / (n * 1000)).toBeGreaterThan(0.97); expect(paid / (n * 1000)).toBeLessThan(1.01);
    }
  });
});

describe("crash clock", () => {
  it("multiplier starts at 1.00x and only rises", () => {
    expect(multiplierAtMs(0)).toBe(100);
    expect(multiplierAtMs(-5)).toBe(100);
    let prev = 100; for (let t = 0; t < 60_000; t += 250) { const m = multiplierAtMs(t); expect(m).toBeGreaterThanOrEqual(prev); prev = m; }
  });
  it("msToReach is the first millisecond that shows the multiplier", () => {
    for (const m of [101, 150, 200, 1000, 5000]) {
      const ms = msToReach(m);
      expect(multiplierAtMs(ms)).toBeGreaterThanOrEqual(m);
      expect(multiplierAtMs(ms - 1)).toBeLessThan(m);
    }
  });
  it("a late cash-out request after the crash gets nothing", () => {
    const crash = 200;
    expect(cashoutFromElapsedMs(msToReach(crash) + 500, crash)).toBeNull();
  });
  it("an on-time cash-out gets the displayed multiplier", () => {
    const m = cashoutFromElapsedMs(msToReach(150), 300);
    expect(m).toBeGreaterThanOrEqual(150); expect(m).toBeLessThan(160);
  });
  it("an instant 1.00x crash never pays", () => {
    expect(cashoutFromElapsedMs(10_000, 100)).toBeNull();
  });
});
