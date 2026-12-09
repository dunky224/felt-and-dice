/**
 * Provable fairness core. Pure: no database, no money, no Node-only APIs, so the
 * exact same code runs on the server and in the public browser verifier.
 *
 *   commitment  = SHA256(serverSeed)                              shown before play
 *   block[i]    = HMAC-SHA256(key = serverSeed,                   (ASCII of the 64-char hex)
 *                             msg = `${clientSeed}:${nonce}:${i}`)
 *   visual[i]   = HMAC-SHA256(serverSeed, `${clientSeed}:${nonce}:visual:${i}`)
 *
 * Each 32-byte block yields eight big-endian uint32 values. A float is
 * uint32 / 2^32, which equals b0/256 + b1/256² + b2/256³ + b3/256⁴.
 */
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";

export const TWO_32 = 0x1_0000_0000;

/** Anything that hands out uniform uint32 values. Games depend only on this. */
export interface RandomSource {
  nextUint32(): number;
}

export interface SeedTriple {
  serverSeed: string;
  clientSeed: string;
  nonce: number;
}

export type StreamName = "outcome" | "visual";

const SERVER_SEED = /^[0-9a-f]{64}$/;
// Printable ASCII without ':' (the field separator), 1-64 chars.
const CLIENT_SEED = /^[\x20-\x39\x3b-\x7e]{1,64}$/;

export function assertServerSeed(s: string): void {
  if (!SERVER_SEED.test(s)) throw new RangeError("server seed must be 64 lowercase hex characters");
}

export function assertClientSeed(s: string): void {
  if (!CLIENT_SEED.test(s)) throw new RangeError("client seed must be 1-64 printable characters without ':'");
}

export function assertNonce(n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("nonce must be a non-negative integer");
}

export function createServerSeed(): string {
  return bytesToHex(randomBytes(32));
}

/** Default client seed for new players: 16 random hex chars. They can change it any time. */
export function createClientSeed(): string {
  return bytesToHex(randomBytes(8));
}

export function hashServerSeed(serverSeed: string): string {
  assertServerSeed(serverSeed);
  return bytesToHex(sha256(utf8ToBytes(serverSeed)));
}

export function verifyCommitment(serverSeed: string, commitment: string): boolean {
  return SERVER_SEED.test(serverSeed) && hashServerSeed(serverSeed) === commitment.toLowerCase();
}

export function hmacBlock(seed: SeedTriple, cursor: number, stream: StreamName = "outcome"): Uint8Array {
  assertServerSeed(seed.serverSeed);
  assertClientSeed(seed.clientSeed);
  assertNonce(seed.nonce);
  const msg = stream === "outcome" ? `${seed.clientSeed}:${seed.nonce}:${cursor}` : `${seed.clientSeed}:${seed.nonce}:visual:${cursor}`;
  return hmac(sha256, utf8ToBytes(seed.serverSeed), utf8ToBytes(msg));
}

/** Deterministic uint32 stream for one bet. */
export class FairStream implements RandomSource {
  private block: Uint8Array = new Uint8Array(0);
  private offset = 0;
  private cursor = 0;
  /** How many uint32 values have been consumed (useful to show in the verifier). */
  drawn = 0;

  private readonly seed: SeedTriple;
  private readonly stream: StreamName;

  constructor(seed: SeedTriple, stream: StreamName = "outcome") {
    this.seed = seed;
    this.stream = stream;
    assertServerSeed(seed.serverSeed);
    assertClientSeed(seed.clientSeed);
    assertNonce(seed.nonce);
  }

  nextUint32(): number {
    if (this.offset + 4 > this.block.length) {
      this.block = hmacBlock(this.seed, this.cursor, this.stream);
      this.cursor += 1;
      this.offset = 0;
    }
    const b = this.block;
    const o = this.offset;
    this.offset += 4;
    this.drawn += 1;
    return ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
  }

  /** Float in [0, 1) from 4 bytes. */
  nextFloat(): number {
    return this.nextUint32() / TWO_32;
  }
}

/** Uniform integer in [0, n) by rejection sampling: no modulo bias. Published as part of the game math. */
export function uniformInt(rng: RandomSource, n: number): number {
  if (!Number.isInteger(n) || n < 1 || n > TWO_32) throw new RangeError(`n must be an integer in [1, 2^32], got ${n}`);
  const limit = TWO_32 - (TWO_32 % n);
  for (;;) {
    const x = rng.nextUint32();
    if (x < limit) return x % n;
  }
}

/** Fisher–Yates shuffle of [0..n) driven by `rng` (used by mines and visual sequences). */
export function shuffledIndices(rng: RandomSource, n: number): number[] {
  const out = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = uniformInt(rng, i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * Crash hash chain. seed[i-1] = SHA256(seed[i]) (hex text), seed[0] is the published terminal hash.
 * Round r uses seed[r]; revealing it proves it chains back to the terminal hash in r steps
 * without revealing any later round.
 */
export function chainBack(seed: string, steps: number): string {
  if (!Number.isSafeInteger(steps) || steps < 0) throw new RangeError("steps must be a non-negative integer");
  let s = seed;
  for (let i = 0; i < steps; i++) s = hashServerSeed(s);
  return s;
}

export function verifyChainLink(roundSeed: string, roundIndex: number, terminalHash: string): boolean {
  if (!SERVER_SEED.test(roundSeed) || !Number.isSafeInteger(roundIndex) || roundIndex < 1) return false;
  return chainBack(roundSeed, roundIndex) === terminalHash.toLowerCase();
}

/** Build a chain of `length` round seeds: returns seeds[1..length] (index 0 = terminal hash). */
export function buildChain(length: number, tail: string = createServerSeed()): string[] {
  if (!Number.isSafeInteger(length) || length < 1) throw new RangeError("length must be a positive integer");
  assertServerSeed(tail);
  const seeds = new Array<string>(length + 1);
  seeds[length] = tail;
  for (let i = length; i > 0; i--) seeds[i - 1] = hashServerSeed(seeds[i]!);
  return seeds;
}
