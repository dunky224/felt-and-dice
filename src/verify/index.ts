/**
 * Bet verifier. Given the public record of a bet and the revealed server seed, replay it
 * and say whether everything matches. Runs in Node and in the browser (no Node APIs).
 */
import { FairStream, verifyCommitment } from "../fairness/index.js";
import { isInstantGame, payoutFor, playInstant } from "../games/originals/index.js";

/** What the public bet API returns. Money as decimal strings of minor units. */
export interface PublicBet {
  id: string;
  game: string;
  currency: string;
  amount: string;
  payout: string;
  multiplierBps: string;
  params: Record<string, unknown>;
  outcome: Record<string, unknown>;
  clientSeed: string;
  nonce: number;
  serverSeedHash: string;
  /** Null until the player rotates the seed pair. */
  serverSeed: string | null;
  createdAt: string;
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface VerifyResult {
  status: "verified" | "mismatch" | "pending_reveal";
  checks: Check[];
  replayed?: { outcome: Record<string, unknown>; multiplierBps: string; payout: string };
}

const canon = (o: unknown): string =>
  JSON.stringify(o, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));

/** Replay a bet. Pass `serverSeed` to try a seed the player saved themselves. */
export function verifyBet(bet: PublicBet, serverSeed: string | null = bet.serverSeed): VerifyResult {
  if (!serverSeed) {
    return { status: "pending_reveal", checks: [{ name: "server seed", ok: false, detail: "Not revealed yet. Rotate your seed pair to reveal it, then verify." }] };
  }
  const checks: Check[] = [];
  const commit = verifyCommitment(serverSeed, bet.serverSeedHash);
  checks.push({ name: "commitment", ok: commit, detail: commit ? "SHA-256(server seed) matches the hash shown before the bet." : "SHA-256(server seed) does not match the committed hash." });
  if (!isInstantGame(bet.game)) {
    checks.push({ name: "game", ok: false, detail: `No verifier for ${bet.game} yet.` });
    return { status: "mismatch", checks };
  }
  const r = playInstant(bet.game, bet.params, new FairStream({ serverSeed, clientSeed: bet.clientSeed, nonce: bet.nonce }));
  const payout = payoutFor(BigInt(bet.amount), r.multiplierBps).toString();
  const sameOutcome = canon(r.outcome) === canon(bet.outcome);
  checks.push({ name: "outcome", ok: sameOutcome, detail: sameOutcome ? `Replayed outcome ${canon(r.outcome)} matches.` : `Replayed ${canon(r.outcome)}, recorded ${canon(bet.outcome)}.` });
  const sameMult = r.multiplierBps.toString() === bet.multiplierBps;
  checks.push({ name: "multiplier", ok: sameMult, detail: `Replayed ${r.multiplierBps} bps, recorded ${bet.multiplierBps} bps.` });
  const samePayout = payout === bet.payout;
  checks.push({ name: "payout", ok: samePayout, detail: `Replayed ${payout}, recorded ${bet.payout} (minor units).` });
  return {
    status: checks.every((c) => c.ok) ? "verified" : "mismatch",
    checks,
    replayed: { outcome: r.outcome, multiplierBps: r.multiplierBps.toString(), payout },
  };
}
