/**
 * Bet verifier. Given the public record of a bet and the revealed server seed, replay it
 * and say whether everything matches. Runs in Node and in the browser (no Node APIs).
 */
import { FairStream, verifyChainLink, verifyCommitment } from "../fairness/index.js";
import { crashPointFor, crashWins } from "../games/originals/crash.js";
import { replayMines } from "../games/originals/mines.js";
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
  /** Crash only: the round's position in the hash chain (serverSeedHash is then the chain's terminal hash). */
  chainIndex?: number | null;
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
  if (bet.game === "crash") {
    const idx = bet.chainIndex ?? 0;
    const linked = verifyChainLink(serverSeed, idx, bet.serverSeedHash);
    checks.push({ name: "commitment", ok: linked, detail: linked ? `Hashing the round seed ${idx} times gives the chain's published terminal hash.` : "The round seed does not chain back to the published terminal hash." });
  } else {
    const commit = verifyCommitment(serverSeed, bet.serverSeedHash);
    checks.push({ name: "commitment", ok: commit, detail: commit ? "SHA-256(server seed) matches the hash shown before the bet." : "SHA-256(server seed) does not match the committed hash." });
  }
  let r: { outcome: Record<string, unknown>; multiplierBps: bigint };
  try {
    r = replay(bet, serverSeed);
  } catch (e) {
    checks.push({ name: "replay", ok: false, detail: `Could not replay: ${(e as Error).message}` });
    return { status: "mismatch", checks };
  }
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

function replay(bet: PublicBet, serverSeed: string): { outcome: Record<string, unknown>; multiplierBps: bigint } {
  const stream = () => new FairStream({ serverSeed, clientSeed: bet.clientSeed, nonce: bet.nonce });
  if (isInstantGame(bet.game)) {
    const r = playInstant(bet.game, bet.params, stream());
    return { outcome: r.outcome, multiplierBps: r.multiplierBps };
  }
  if (bet.game === "crash") {
    const crashPoint = crashPointFor(serverSeed, bet.clientSeed);
    // The cash-out moment is the player's choice; the seeds decide whether it beat the crash.
    const cashedOutAt = typeof bet.outcome.cashedOutAt === "number" ? bet.outcome.cashedOutAt : null;
    const win = crashWins(cashedOutAt, crashPoint);
    return { outcome: { crashPoint, cashedOutAt: win ? cashedOutAt : null }, multiplierBps: win ? BigInt(cashedOutAt!) * 100n : 0n };
  }
  if (bet.game === "mines") {
    const mines = Number(bet.params.mines);
    const picks = Array.isArray(bet.outcome.picks) ? (bet.outcome.picks as number[]) : [];
    const r = replayMines(mines, picks, stream());
    return { outcome: { picks, minePositions: r.positions, busted: r.busted }, multiplierBps: r.multiplierBps };
  }
  throw new Error(`no verifier for ${bet.game}`);
}
