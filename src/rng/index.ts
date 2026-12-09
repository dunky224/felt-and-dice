/**
 * Server-side random number generation.
 *
 * Every game draws randomness through the `RandomSource` interface, so the
 * game rules never touch Math.random() and can be tested with fixed seeds.
 *
 * Two sources are provided:
 *  - `SeededRandom`: deterministic HMAC-SHA256 stream derived from a secret
 *    server seed, a player-visible client seed and a per-round nonce. The
 *    server publishes sha256(serverSeed) before the round and reveals the
 *    seed afterwards, so any round can be re-verified ("commit-reveal").
 *  - `CryptoRandom`: buffered crypto.randomBytes, for simulations and any
 *    randomness that does not need to be replayable.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";

export interface RandomSource {
  /** Uniform integer in [0, 2^32). */
  nextUint32(): number;
}

const TWO_32 = 0x1_0000_0000;
const TWO_52 = 2 ** 52;

/** Uniform integer in [0, maxExclusive), without modulo bias (rejection sampling). */
export function randomInt(rng: RandomSource, maxExclusive: number): number {
  if (!Number.isInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > TWO_32) {
    throw new RangeError(`maxExclusive must be an integer in [1, 2^32], got ${maxExclusive}`);
  }
  const limit = TWO_32 - (TWO_32 % maxExclusive);
  for (;;) {
    const x = rng.nextUint32();
    if (x < limit) return x % maxExclusive;
  }
}

/** Uniform integer in [0, 2^52). Exactly representable as a double. */
export function randomUint52(rng: RandomSource): number {
  const hi = rng.nextUint32() >>> 12; // 20 bits
  const lo = rng.nextUint32(); // 32 bits
  return hi * TWO_32 + lo;
}

/** Uniform float in [0, 1) with 52 bits of precision. */
export function randomFloat(rng: RandomSource): number {
  return randomUint52(rng) / TWO_52;
}

/** In-place Fisher–Yates shuffle. Returns the same array. */
export function shuffle<T>(rng: RandomSource, items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(rng, i + 1);
    const tmp = items[i] as T;
    items[i] = items[j] as T;
    items[j] = tmp;
  }
  return items;
}

export interface RoundSeed {
  /** Secret until the round (or seed rotation) ends. 64 hex chars. */
  serverSeed: string;
  /** Chosen by the player, or defaulted by the server. */
  clientSeed: string;
  /** Incremented for every round played on the same seed pair. */
  nonce: number;
}

export function createServerSeed(): string {
  return randomBytes(32).toString("hex");
}

/** Commitment published to the player before the round. */
export function hashServerSeed(serverSeed: string): string {
  return createHash("sha256").update(serverSeed, "utf8").digest("hex");
}

export function verifyServerSeed(serverSeed: string, publishedHash: string): boolean {
  return hashServerSeed(serverSeed) === publishedHash.toLowerCase();
}

/**
 * Deterministic stream: block_i = HMAC-SHA256(serverSeed, `${clientSeed}:${nonce}:${i}`),
 * consumed 4 bytes at a time, big-endian.
 */
export class SeededRandom implements RandomSource {
  private block: Buffer = Buffer.alloc(0);
  private offset = 0;
  private counter = 0;

  constructor(private readonly seed: RoundSeed) {
    if (!/^[0-9a-f]{64}$/.test(seed.serverSeed)) {
      throw new Error("serverSeed must be 64 lowercase hex characters");
    }
    if (seed.clientSeed.length === 0 || seed.clientSeed.length > 64) {
      throw new Error("clientSeed must be 1-64 characters");
    }
    if (!Number.isSafeInteger(seed.nonce) || seed.nonce < 0) {
      throw new Error("nonce must be a non-negative integer");
    }
  }

  nextUint32(): number {
    if (this.offset + 4 > this.block.length) {
      this.block = createHmac("sha256", this.seed.serverSeed)
        .update(`${this.seed.clientSeed}:${this.seed.nonce}:${this.counter}`)
        .digest();
      this.counter += 1;
      this.offset = 0;
    }
    const value = this.block.readUInt32BE(this.offset);
    this.offset += 4;
    return value;
  }
}

/** Non-replayable cryptographic randomness, buffered for throughput. */
export class CryptoRandom implements RandomSource {
  private buf: Buffer = Buffer.alloc(0);
  private offset = 0;

  constructor(private readonly bufferSize = 64 * 1024) {}

  nextUint32(): number {
    if (this.offset + 4 > this.buf.length) {
      this.buf = randomBytes(this.bufferSize);
      this.offset = 0;
    }
    const value = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return value;
  }
}
