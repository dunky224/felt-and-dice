import { describe, expect, it } from "vitest";
import { CryptoRandom, SeededRandom, createServerSeed, hashServerSeed, randomFloat, randomInt, shuffle, verifyServerSeed, type RandomSource } from "../src/rng/index.js";

const seed = { serverSeed: "a".repeat(64), clientSeed: "player", nonce: 7 };

describe("SeededRandom", () => {
  it("is deterministic for the same seed triple", () => {
    const a = new SeededRandom(seed), b = new SeededRandom(seed);
    for (let i = 0; i < 100; i++) expect(a.nextUint32()).toBe(b.nextUint32());
  });
  it("differs when the nonce or client seed changes", () => {
    const base = new SeededRandom(seed).nextUint32();
    expect(new SeededRandom({ ...seed, nonce: 8 }).nextUint32()).not.toBe(base);
    expect(new SeededRandom({ ...seed, clientSeed: "other" }).nextUint32()).not.toBe(base);
  });
  it("matches a fixed known vector (guards against accidental algorithm changes)", () => {
    const r = new SeededRandom(seed);
    expect([r.nextUint32(), r.nextUint32(), r.nextUint32()]).toMatchInlineSnapshot(`
      [
        1020908602,
        2631395662,
        715840469,
      ]
    `);
  });
  it("rejects malformed seeds", () => {
    expect(() => new SeededRandom({ ...seed, serverSeed: "xyz" })).toThrow();
    expect(() => new SeededRandom({ ...seed, nonce: -1 })).toThrow();
    expect(() => new SeededRandom({ ...seed, clientSeed: "" })).toThrow();
  });
});

describe("commit-reveal", () => {
  it("verifies a revealed seed against its published hash", () => {
    const s = createServerSeed();
    const h = hashServerSeed(s);
    expect(verifyServerSeed(s, h)).toBe(true);
    expect(verifyServerSeed(createServerSeed(), h)).toBe(false);
  });
});

describe("randomInt", () => {
  it("stays in range and is unbiased (chi-square, 6 buckets)", () => {
    const rng = new CryptoRandom();
    const n = 120_000, k = 6, counts = new Array(k).fill(0);
    for (let i = 0; i < n; i++) counts[randomInt(rng, k)]++;
    const expected = n / k;
    const chi = counts.reduce((s, c) => s + (c - expected) ** 2 / expected, 0);
    expect(chi).toBeLessThan(20.5); // df=5, p=0.001
  });
  it("rejects values from the biased tail", () => {
    // maxExclusive 3: limit = 2^32 - 1; the value 2^32-1 must be redrawn.
    const seq = [0xffffffff, 4];
    const rng: RandomSource = { nextUint32: () => seq.shift()! };
    expect(randomInt(rng, 3)).toBe(1);
  });
  it("validates its argument", () => {
    const rng = new CryptoRandom();
    expect(() => randomInt(rng, 0)).toThrow();
    expect(() => randomInt(rng, 1.5)).toThrow();
    expect(randomInt(rng, 1)).toBe(0);
  });
});

describe("randomFloat and shuffle", () => {
  it("float is in [0,1)", () => {
    const rng = new CryptoRandom();
    for (let i = 0; i < 10_000; i++) { const f = randomFloat(rng); expect(f).toBeGreaterThanOrEqual(0); expect(f).toBeLessThan(1); }
  });
  it("shuffle keeps every element and gives each position a uniform spread", () => {
    const rng = new CryptoRandom();
    const counts = Array.from({ length: 4 }, () => new Array(4).fill(0));
    for (let i = 0; i < 40_000; i++) {
      const a = shuffle(rng, [0, 1, 2, 3]);
      expect([...a].sort()).toEqual([0, 1, 2, 3]);
      a.forEach((v, pos) => counts[pos]![v]++);
    }
    for (const row of counts) for (const c of row) expect(Math.abs(c - 10_000)).toBeLessThan(500);
  });
});
