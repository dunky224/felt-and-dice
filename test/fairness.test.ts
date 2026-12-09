import { createHash, createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FairStream, TWO_32, assertClientSeed, createClientSeed, createServerSeed, hashServerSeed, hmacBlock, shuffledIndices, uniformInt, verifyCommitment,
} from "../src/fairness/index.js";

const SEED = "a3f1c2e4b5d6978812345678abcdef0123456789abcdef0123456789abcdef01";

describe("fairness core", () => {
  it("commits with SHA-256 of the seed text and verifies it", () => {
    expect(hashServerSeed(SEED)).toBe(createHash("sha256").update(SEED, "utf8").digest("hex"));
    expect(verifyCommitment(SEED, hashServerSeed(SEED))).toBe(true);
    expect(verifyCommitment(SEED, hashServerSeed(SEED).toUpperCase())).toBe(true);
    expect(verifyCommitment(SEED.replace(/1$/, "2"), hashServerSeed(SEED))).toBe(false);
    expect(verifyCommitment("nothex", hashServerSeed(SEED))).toBe(false);
  });

  it("derives blocks exactly as published: HMAC-SHA256(serverSeed, clientSeed:nonce:cursor)", () => {
    const seed = { serverSeed: SEED, clientSeed: "lucky", nonce: 7 };
    for (const cursor of [0, 1, 5]) {
      const expected = createHmac("sha256", SEED).update(`lucky:7:${cursor}`).digest();
      expect(Buffer.from(hmacBlock(seed, cursor))).toEqual(expected);
    }
    const visual = createHmac("sha256", SEED).update("lucky:7:visual:0").digest();
    expect(Buffer.from(hmacBlock(seed, 0, "visual"))).toEqual(visual);
  });

  it("reads uint32s big-endian, eight per block, then moves to the next cursor", () => {
    const seed = { serverSeed: SEED, clientSeed: "lucky", nonce: 0 };
    const b0 = createHmac("sha256", SEED).update("lucky:0:0").digest();
    const b1 = createHmac("sha256", SEED).update("lucky:0:1").digest();
    const s = new FairStream(seed);
    const got = Array.from({ length: 10 }, () => s.nextUint32());
    const want = [...Array.from({ length: 8 }, (_, i) => b0.readUInt32BE(i * 4)), b1.readUInt32BE(0), b1.readUInt32BE(4)];
    expect(got).toEqual(want);
    const f = new FairStream(seed).nextFloat();
    expect(f).toBe(b0[0]! / 256 + b0[1]! / 256 ** 2 + b0[2]! / 256 ** 3 + b0[3]! / 256 ** 4);
  });

  it("gives different streams for different nonces, client seeds and the visual sub-stream", () => {
    const first = (clientSeed: string, nonce: number, stream: "outcome" | "visual" = "outcome") => new FairStream({ serverSeed: SEED, clientSeed, nonce }, stream).nextUint32();
    const values = new Set([first("a", 0), first("a", 1), first("b", 0), first("a", 0, "visual")]);
    expect(values.size).toBe(4);
  });

  it("validates its inputs", () => {
    expect(() => new FairStream({ serverSeed: SEED.toUpperCase(), clientSeed: "x", nonce: 0 })).toThrow();
    expect(() => new FairStream({ serverSeed: SEED, clientSeed: "", nonce: 0 })).toThrow();
    expect(() => new FairStream({ serverSeed: SEED, clientSeed: "a:b", nonce: 0 })).toThrow();
    expect(() => new FairStream({ serverSeed: SEED, clientSeed: "x".repeat(65), nonce: 0 })).toThrow();
    expect(() => new FairStream({ serverSeed: SEED, clientSeed: "x", nonce: -1 })).toThrow();
    expect(() => new FairStream({ serverSeed: SEED, clientSeed: "x", nonce: 1.5 })).toThrow();
    expect(() => assertClientSeed("tab\there")).toThrow();
    expect(/^[0-9a-f]{64}$/.test(createServerSeed())).toBe(true);
    expect(() => assertClientSeed(createClientSeed())).not.toThrow();
  });

  it("uniformInt rejects the biased tail, so every value is equally likely", () => {
    const n = 3;
    const limit = TWO_32 - (TWO_32 % n);
    const queue = [limit, limit + 1, TWO_32 - 1, 5];
    const fake = { nextUint32: () => queue.shift()! };
    expect(uniformInt(fake, n)).toBe(5 % 3);
    expect(queue).toHaveLength(0);
    expect(() => uniformInt(fake, 0)).toThrow();
  });

  it("shuffles into a permutation deterministically", () => {
    const a = shuffledIndices(new FairStream({ serverSeed: SEED, clientSeed: "m", nonce: 3 }), 25);
    const b = shuffledIndices(new FairStream({ serverSeed: SEED, clientSeed: "m", nonce: 3 }), 25);
    expect(a).toEqual(b);
    expect([...a].sort((x, y) => x - y)).toEqual(Array.from({ length: 25 }, (_, i) => i));
  });

  it("is isolated: no imports from money, db, wallet, server or Node built-ins", () => {
    const dir = join(import.meta.dirname, "..", "src", "fairness");
    for (const f of readdirSync(dir)) {
      const src = readFileSync(join(dir, f), "utf8");
      expect(src, f).not.toMatch(/from\s+["'](node:|\.\.\/(money|db|wallet|server|bets))/);
    }
  });
});
