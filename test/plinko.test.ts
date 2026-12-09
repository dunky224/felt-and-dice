import { describe, expect, it } from "vitest";
import { createServerSeed } from "../src/fairness/index.js";
import { PLINKO_TABLES } from "../src/games/originals/plinko-tables.js";
import { RISKS, generatePlinkoTable, parsePlinkoParams, playPlinko, plinkoExactRtp, plinkoTable } from "../src/games/originals/plinko.js";
import { simulateInstant } from "../src/sim/originals.js";

const ratio = (r: { num: bigint; den: bigint }) => Number((r.num * 1_000_000_000n) / r.den) / 1e9;

describe("plinko tables", () => {
  it("committed tables match the published formula exactly", () => {
    expect(Object.keys(PLINKO_TABLES)).toHaveLength(27);
    for (const risk of RISKS) for (let rows = 8; rows <= 16; rows++) {
      expect(plinkoTable(rows, risk), `${rows}:${risk}`).toEqual(generatePlinkoTable(rows, risk));
    }
  });

  it("every table returns ≤ 99% and within 2/2^n of it, is symmetric, and rises from the centre out", () => {
    for (const risk of RISKS) for (let rows = 8; rows <= 16; rows++) {
      const p = { rows, risk };
      const r = plinkoExactRtp(p);
      expect(r.num * 100n <= r.den * 99n, `${rows}:${risk}`).toBe(true);
      expect(0.99 - ratio(r)).toBeLessThanOrEqual(2 / 2 ** rows);
      const t = plinkoTable(rows, risk);
      expect(t).toEqual([...t].reverse());
      for (let k = 0; k < Math.floor(rows / 2); k++) expect(t[k]!).toBeGreaterThanOrEqual(t[k + 1]!);
      expect(Math.min(...t)).toBeGreaterThan(0);
    }
  });

  it("riskier tables have higher edges and lower centres", () => {
    for (let rows = 8; rows <= 16; rows++) {
      const [lo, md, hi] = RISKS.map((r) => plinkoTable(rows, r));
      expect(lo![0]!).toBeLessThan(md![0]!);
      expect(md![0]!).toBeLessThan(hi![0]!);
      const c = Math.floor(rows / 2);
      expect(lo![c]!).toBeGreaterThan(hi![c]!);
    }
  });
});

describe("plinko play", () => {
  it("draws one direction per row and lands in slot = number of rights", () => {
    const draws = [0, 1, 1, 0, 1, 1, 1, 0]; // uniformInt(2) on these uint32 values returns them unchanged
    const r = playPlinko(parsePlinkoParams({ rows: 8, risk: "medium" }), { nextUint32: () => draws.shift()! });
    expect(r.outcome).toEqual({ path: [0, 1, 1, 0, 1, 1, 1, 0], slot: 5 });
    expect(r.multiplierBps).toBe(BigInt(plinkoTable(8, "medium")[5]!) * 100n);
    expect(draws).toHaveLength(0);
  });

  it("validates params", () => {
    for (const bad of [{ rows: 7, risk: "low" }, { rows: 17, risk: "low" }, { rows: 10, risk: "extreme" }, { rows: 10.5, risk: "low" }, null]) {
      expect(() => parsePlinkoParams(bad)).toThrow();
    }
  });

  for (const p of [{ rows: 16, risk: "high" }, { rows: 12, risk: "medium" }, { rows: 8, risk: "low" }] as const) {
    it(`RTP over 1,000,000 drops: ${p.rows} rows ${p.risk}`, () => {
      const r = simulateInstant("plinko", p, 1_000_000, createServerSeed());
      const exact = ratio(plinkoExactRtp(p));
      expect(Math.abs(r.rtp - exact), `sim ${r.rtp} vs ${exact} (σ ${r.stdError})`).toBeLessThan(4 * r.stdError);
    }, 180_000);
  }
});
