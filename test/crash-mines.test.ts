import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BETTING_MS, COOLDOWN_MS, CrashEngine } from "../src/bets/crash.js";
import { MinesService } from "../src/bets/mines.js";
import { BetError, BetService } from "../src/bets/service.js";
import type { Database } from "../src/db/index.js";
import { FairStream, buildChain, chainBack, createServerSeed, hashServerSeed, verifyChainLink } from "../src/fairness/index.js";
import { CRASH_MIN_CASHOUT, crashPointFor, crashWins, msToReach, multiplierAt } from "../src/games/originals/crash.js";
import { curveSurvivalCount } from "../src/games/originals/limbo.js";
import { edgeBps, minePositions, minesExactRtp, minesMultiplierBps, replayMines } from "../src/games/originals/mines.js";
import { MoneyLedger, move } from "../src/money/ledger.js";
import { verifyBet } from "../src/verify/index.js";
import { BACKENDS } from "./helpers/db.js";

const SALT = "00000000000000000001e8d1b1f0c3a7d0f2c3b5a6e7f8091a2b3c4d5e6f7a8b";
const ratio = (r: { num: bigint; den: bigint }) => Number((r.num * 1_000_000_000n) / r.den) / 1e9;

describe("hash chain", () => {
  it("links every round seed back to the terminal hash, and nothing else does", () => {
    const seeds = buildChain(50);
    expect(seeds[0]).toBe(hashServerSeed(seeds[1]!));
    for (const i of [1, 2, 25, 50]) expect(verifyChainLink(seeds[i]!, i, seeds[0]!)).toBe(true);
    expect(verifyChainLink(seeds[10]!, 9, seeds[0]!)).toBe(false);
    expect(verifyChainLink(createServerSeed(), 10, seeds[0]!)).toBe(false);
    expect(chainBack(seeds[30]!, 5)).toBe(seeds[25]);
  });
});

describe("crash math", () => {
  it("multiplier timing is monotonic and msToReach is the first ms at the target", () => {
    let prev = 0;
    for (let t = 0; t < 200_000; t += 37) { const m = multiplierAt(t); expect(m).toBeGreaterThanOrEqual(prev); prev = m; }
    for (const target of [101, 150, 200, 1000, 12_345, 1_000_000, 100_000_000]) {
      const t = msToReach(target);
      expect(multiplierAt(t)).toBeGreaterThanOrEqual(target);
      expect(multiplierAt(t - 1)).toBeLessThan(target);
    }
    expect(msToReach(100)).toBe(0);
    expect(msToReach(200)).toBeGreaterThan(11_500);
    expect(msToReach(200)).toBeLessThan(11_600);
  });

  it("wins iff 1.01 ≤ cash-out ≤ crash point", () => {
    expect(crashWins(200, 200)).toBe(true);
    expect(crashWins(201, 200)).toBe(false);
    expect(crashWins(100, 500)).toBe(false);
    expect(crashWins(null, 500)).toBe(false);
  });

  it(`returns 99% at every cash-out target over 1,000,000 simulated rounds`, () => {
    const targets = [101, 150, 200, 500, 1000];
    const won = new Map(targets.map((t) => [t, 0]));
    const seeds = buildChain(1);
    let bust = 0;
    const N = 1_000_000;
    // Independent rounds: a fresh round seed each time (as a chain would give), fixed public salt.
    let s = seeds[1]!;
    for (let i = 0; i < N; i++) {
      s = hashServerSeed(s);
      const cp = crashPointFor(s, SALT);
      if (cp === 100) bust++;
      for (const t of targets) if (crashWins(t, cp)) won.set(t, won.get(t)! + 1);
    }
    expect(bust / N).toBeCloseTo(0.0198, 2);
    for (const t of targets) {
      const p = Number(curveSurvivalCount(t)) / 2 ** 32;
      const rtp = (won.get(t)! / N) * (t / 100);
      const sigma = (t / 100) * Math.sqrt((p * (1 - p)) / N);
      expect(Math.abs(rtp - p * (t / 100)), `target ${t}: sim ${rtp}`).toBeLessThan(4 * sigma);
      expect(p * (t / 100)).toBeLessThanOrEqual(0.99);
    }
  }, 120_000);
});

describe("mines math", () => {
  it("has exact RTP of 1 − edge at every pick count (before rounding) and never above it", () => {
    for (let m = 1; m <= 24; m++) {
      const edge = edgeBps(m);
      for (let k = 1; k <= 25 - m; k++) {
        const r = minesExactRtp(m, k);
        expect(r.num * 10_000n <= r.den * BigInt(10_000 - edge), `m=${m} k=${k}`).toBe(true);
        expect(ratio(r)).toBeGreaterThan((10_000 - edge) / 10_000 - 0.0001);
      }
    }
    expect(minesMultiplierBps(1, 1)).toBe(10_312n); // 0.99 × 25/24
    expect(minesMultiplierBps(24, 1)).toBe(242_500n); // 0.97 × 25
  });

  it("places exactly m distinct mines and replays games correctly", () => {
    const seed = { serverSeed: createServerSeed(), clientSeed: "c", nonce: 4 };
    const pos = minePositions(5, new FairStream(seed));
    expect(new Set(pos).size).toBe(5);
    const safe = Array.from({ length: 25 }, (_, i) => i).filter((t) => !pos.includes(t));
    expect(replayMines(5, safe.slice(0, 3), new FairStream(seed))).toMatchObject({ busted: false, multiplierBps: minesMultiplierBps(5, 3) });
    expect(replayMines(5, [safe[0]!, pos[0]!], new FairStream(seed))).toMatchObject({ busted: true, multiplierBps: 0n });
    expect(() => replayMines(5, [pos[0]!, safe[0]!], new FairStream(seed))).toThrow();
    expect(() => replayMines(5, [safe[0]!, safe[0]!], new FairStream(seed))).toThrow();
  });

  for (const [mines, stopAt] of [[3, 4], [10, 2], [20, 1]] as const) {
    it(`RTP over 1,000,000 games: ${mines} mines, cash out after ${stopAt}`, () => {
      const serverSeed = createServerSeed();
      const N = 1_000_000;
      let won = 0;
      for (let nonce = 0; nonce < N; nonce++) {
        const pos = new Set(minePositions(mines, new FairStream({ serverSeed, clientSeed: "sim", nonce })));
        // Fixed strategy: pick tiles 0, 1, 2, ... in order.
        let ok = true;
        for (let t = 0; t < stopAt; t++) if (pos.has(t)) { ok = false; break; }
        if (ok) won++;
      }
      const mult = Number(minesMultiplierBps(mines, stopAt)) / 10_000;
      const p = won / N;
      const exact = ratio(minesExactRtp(mines, stopAt));
      const pExact = exact / mult;
      const sigma = mult * Math.sqrt((pExact * (1 - pExact)) / N);
      expect(Math.abs(p * mult - exact), `sim ${p * mult} vs ${exact}`).toBeLessThan(4 * sigma);
    }, 180_000);
  }
});

for (const backend of BACKENDS) {
  describe(`crash engine on ${backend.name}`, () => {
    let db: Database;
    let ledger: MoneyLedger;
    let clock = 1_700_000_000_000;
    let engine: CrashEngine;
    let n = 0;
    const pid = () => `cr_${backend.name}_${++n}`;
    const rid = () => `r${++n}`;
    const fund = (p: string, amount: bigint) =>
      ledger.postNow({ kind: "deposit", currency: "BTC", idempotencyKey: `fund_${p}_${++n}`, legs: move({ system: "external" }, { player: p }, amount) });
    const state = () => engine.publicState();
    /** Advance the clock to the next round's betting phase. */
    const toBetting = async () => {
      // A round can run ~230 s before crashing (1,000,000x cap), plus cooldown.
      for (let i = 0; i < 300; i++) {
        const s = await state();
        if (s.round?.phase === "betting" && clock < s.round.bettingEndsMs) return s.round;
        clock += 1_000;
      }
      const s = await state();
      throw new Error("never reached betting: " + JSON.stringify({ clock, round: s.round }));
    };
    /** Run until the open round crashes, returning its crash point. */
    const runToCrash = async () => {
      for (let i = 0; i < 2000; i++) {
        await engine.tick();
        const s = await state();
        if (s.round?.phase === "crashed") return s.round;
        clock += 250;
      }
      throw new Error("never crashed");
    };

    beforeAll(async () => {
      db = await backend.open();
      ledger = new MoneyLedger(db);
      engine = new CrashEngine(db, () => clock, undefined, () => undefined);
    });
    afterAll(async () => { await db.close(); });

    it("does nothing until a chain is activated with a public salt", async () => {
      expect((await state()).round).toBeNull();
      const { chainId, terminalHash } = await engine.createChain(2_500);
      expect((await state()).round).toBeNull();
      await expect(engine.activateChain(chainId, "not-hex", "x")).rejects.toThrow();
      await engine.activateChain(chainId, SALT, "bitcoin block 900000");
      const s = await state();
      expect(s.round).toMatchObject({ index: 1, phase: "betting", crashPoint: null });
      expect(s.chain).toEqual({ terminalHash, salt: SALT, saltSource: "bitcoin block 900000" });
    });

    it("plays rounds in chain order with the published crash points, and never leaks a live crash point", async () => {
      const seen: { index: number; crashPoint: number }[] = [];
      for (let i = 0; i < 5; i++) {
        await toBetting();
        clock += BETTING_MS;
        const live = await state();
        if (live.round?.phase !== "crashed") expect(live.round?.crashPoint).toBeNull();
        else expect(live.round.crashPoint).toBe(100); // instant bust: already over, so public
        const crashed = await runToCrash();
        seen.push({ index: crashed.index, crashPoint: crashed.crashPoint! });
        clock += COOLDOWN_MS;
      }
      expect(seen.map((s) => s.index)).toEqual(seen.map((_, i) => seen[0]!.index + i));
      const seeds = await db.query<{ idx: number; seed: string }>("SELECT idx, seed FROM crash_chain_seeds WHERE idx <= 10 ORDER BY idx");
      for (const s of seen) expect(s.crashPoint).toBe(crashPointFor(seeds.rows.find((r) => r.idx === s.index)!.seed, SALT));
    });

    it("settles auto cash-outs exactly: win at the target if it is ≤ the crash point, else lose", async () => {
      const players = [pid(), pid(), pid()];
      for (const p of players) await fund(p, 100_000n);
      const round = await toBetting();
      const seed = (await db.query<{ seed: string }>("SELECT seed FROM crash_chain_seeds WHERE idx = $1 AND chain_id = (SELECT id FROM crash_chains WHERE status = 'active')", [round.index])).rows[0]!.seed;
      const cp = crashPointFor(seed, SALT);
      const targets = [101, Math.max(101, cp), cp + 1];
      for (let i = 0; i < 3; i++) await engine.placeBet(players[i]!, { currency: "BTC", amount: 10_000n, autoCashout: targets[i], requestId: rid() });
      clock += BETTING_MS;
      await runToCrash();
      for (let i = 0; i < 3; i++) {
        const b = (await engine.myBet(players[i]!))!;
        const shouldWin = crashWins(targets[i]!, cp);
        expect(b.status, `target ${targets[i]} vs crash ${cp}`).toBe(shouldWin ? "won" : "lost");
        expect(await ledger.balance({ player: players[i]! }, "BTC")).toBe(shouldWin ? 90_000n + (10_000n * BigInt(targets[i]!)) / 100n : 90_000n);
      }
      expect((await ledger.audit()).problems).toEqual([]);
    });

    it("manual cash-out pays the multiplier at request time, refuses before 1.01× and after the crash", async () => {
      // Find a round that runs long enough to cash out manually.
      for (let attempt = 0; attempt < 40; attempt++) {
        const round = await toBetting();
        const seed = (await db.query<{ seed: string }>("SELECT s.seed FROM crash_chain_seeds s JOIN crash_chains c ON c.id = s.chain_id WHERE c.status = 'active' AND s.idx = $1", [round.index])).rows[0]!.seed;
        const cp = crashPointFor(seed, SALT);
        if (cp < 150) { clock += BETTING_MS; await runToCrash(); clock += COOLDOWN_MS; continue; }
        const p = pid();
        await fund(p, 50_000n);
        await engine.placeBet(p, { currency: "BTC", amount: 10_000n, requestId: rid() });
        await expect(engine.cashOut(p)).rejects.toThrow(/hasn't started/);
        clock = round.bettingEndsMs + 10;
        await expect(engine.cashOut(p)).rejects.toThrow(/1\.01/);
        clock = round.bettingEndsMs + msToReach(140) + 3;
        const m = multiplierAt(clock - round.bettingEndsMs);
        const won = await engine.cashOut(p);
        expect(won).toMatchObject({ status: "won", cashedOutAt: m, payout: ((10_000n * BigInt(m)) / 100n).toString() });
        expect(await engine.cashOut(p)).toMatchObject({ status: "won", cashedOutAt: m }); // idempotent
        // A second player who waits too long loses.
        await runToCrash();
        clock += COOLDOWN_MS;
        const late = pid();
        await fund(late, 50_000n);
        const r2 = await toBetting();
        await engine.placeBet(late, { currency: "BTC", amount: 10_000n, autoCashout: 100_000_000, requestId: rid() });
        const seed2 = (await db.query<{ seed: string }>("SELECT s.seed FROM crash_chain_seeds s JOIN crash_chains c ON c.id = s.chain_id WHERE c.status = 'active' AND s.idx = $1", [r2.index])).rows[0]!.seed;
        clock = r2.bettingEndsMs + msToReach(crashPointFor(seed2, SALT)) + 1;
        const after = await engine.cashOut(late).catch((e: Error) => e);
        expect(after instanceof Error ? after.message : after.status).toMatch(/lost|no bet|crashed/);
        expect(await ledger.balance({ player: late }, "BTC")).toBe(40_000n);
        return;
      }
      throw new Error("no long round found");
    });

    it("refuses bets outside the betting window, duplicates, and bad input", async () => {
      const p = pid();
      await fund(p, 100_000n);
      const round = await toBetting();
      await engine.placeBet(p, { currency: "BTC", amount: 1_000n, requestId: "same" });
      expect((await engine.placeBet(p, { currency: "BTC", amount: 1_000n, requestId: "same" })).roundId).toBe(round.id);
      await expect(engine.placeBet(p, { currency: "BTC", amount: 1_000n, requestId: rid() })).rejects.toThrow(/already have a bet/);
      for (const bad of [{ autoCashout: 100 }, { autoCashout: 1.5 }, { currency: "DOGE" }, { amount: 10n }]) {
        await expect(engine.placeBet(pid(), { currency: "BTC", amount: 1_000n, requestId: rid(), ...bad })).rejects.toBeInstanceOf(BetError);
      }
      clock = round.bettingEndsMs;
      await expect(engine.placeBet(pid(), { currency: "BTC", amount: 1_000n, requestId: rid() })).rejects.toThrow(/closed/);
    });

    it("caps the auto cash-out at the max-profit multiplier", async () => {
      const p = pid();
      await fund(p, 5_000_000n);
      await toBetting();
      const b = await engine.placeBet(p, { currency: "BTC", amount: 1_000_000n, autoCashout: 1_000, requestId: rid() });
      expect(b.autoCashout).toBe(300); // (1,000,000 + 2,000,000) / 1,000,000 = 3.00x
    });

    it("every settled crash bet verifies against the chain", async () => {
      clock += BETTING_MS;
      await runToCrash();
      const rows = await db.query<{ id: string }>("SELECT id FROM bets WHERE game = 'crash'");
      expect(rows.rows.length).toBeGreaterThan(3);
      const bets = new BetService(db);
      for (const r of rows.rows) {
        const bet = (await bets.get(r.id))!;
        expect(bet.chainIndex).toBeGreaterThan(0);
        const v = verifyBet(bet);
        expect(v.status, JSON.stringify(v.checks)).toBe("verified");
        expect(verifyBet({ ...bet, outcome: { ...bet.outcome, crashPoint: (bet.outcome.crashPoint as number) + 1 } }).status).toBe("mismatch");
      }
      expect((await ledger.audit()).problems).toEqual([]);
    });
  });

  describe(`mines on ${backend.name}`, () => {
    let db: Database;
    let ledger: MoneyLedger;
    let bets: BetService;
    let mines: MinesService;
    let n = 0;
    const pid = () => `mn_${backend.name}_${++n}`;
    const rid = () => `r${++n}`;
    const fund = (p: string, amount: bigint) =>
      ledger.postNow({ kind: "deposit", currency: "BTC", idempotencyKey: `fund_${p}_${++n}`, legs: move({ system: "external" }, { player: p }, amount) });
    /** Mine positions for the player's live game, computed the way the verifier would. */
    const board = async (p: string) => {
      const r = await db.query<{ server_seed: string; client_seed: string; nonce: string; mines: number }>(
        "SELECT s.server_seed, s.client_seed, g.nonce::text AS nonce, g.mines FROM mines_games g JOIN seed_pairs s ON s.id = g.seed_pair_id WHERE g.player_ref = $1 AND g.status = 'live'", [p],
      );
      const g = r.rows[0]!;
      return minePositions(g.mines, new FairStream({ serverSeed: g.server_seed, clientSeed: g.client_seed, nonce: Number(g.nonce) }));
    };

    beforeAll(async () => {
      db = await backend.open();
      ledger = new MoneyLedger(db);
      bets = new BetService(db);
      mines = new MinesService(db, bets);
    });
    afterAll(async () => { await db.close(); });

    it("plays a winning game: stake on start, payout on cash-out, verifiable after rotation", async () => {
      const p = pid();
      await fund(p, 100_000n);
      const g = await mines.start(p, { currency: "BTC", amount: 10_000n, params: { mines: 3 }, requestId: rid() });
      expect(g).toMatchObject({ status: "live", picks: [], minePositions: null, nextMultiplierBps: minesMultiplierBps(3, 1).toString() });
      expect(await ledger.balance({ player: p }, "BTC")).toBe(90_000n);
      await expect(mines.cashOut(p)).rejects.toThrow(/at least one/);
      const pos = await board(p);
      const safe = Array.from({ length: 25 }, (_, i) => i).filter((t) => !pos.includes(t));
      await mines.reveal(p, safe[0]);
      await expect(mines.reveal(p, safe[0])).rejects.toThrow(/already/);
      await mines.reveal(p, safe[1]);
      await expect(bets.rotate(p)).rejects.toThrow(/Finish your mines game/);
      const done = await mines.cashOut(p);
      const payout = (10_000n * minesMultiplierBps(3, 2)) / 10_000n;
      expect(done).toMatchObject({ status: "cashed", payout: payout.toString(), minePositions: pos });
      expect(await ledger.balance({ player: p }, "BTC")).toBe(90_000n + payout);
      await bets.rotate(p);
      const v = verifyBet((await bets.get(done.id))!);
      expect(v.status, JSON.stringify(v.checks)).toBe("verified");
    });

    it("busts on a mine, records the loss, and the verifier catches a forged safe result", async () => {
      const p = pid();
      await fund(p, 100_000n);
      const g = await mines.start(p, { currency: "BTC", amount: 10_000n, params: { mines: 5 }, requestId: rid() });
      const pos = await board(p);
      const lost = await mines.reveal(p, pos[2]);
      expect(lost).toMatchObject({ status: "busted", payout: "0", minePositions: pos });
      await expect(mines.reveal(p, 0)).rejects.toThrow(/no mines game/);
      expect(await ledger.balance({ player: p }, "BTC")).toBe(90_000n);
      await bets.rotate(p);
      const bet = (await bets.get(g.id))!;
      expect(verifyBet(bet).status).toBe("verified");
      expect(verifyBet({ ...bet, payout: "19000", multiplierBps: "19000", outcome: { ...bet.outcome, busted: false } }).status).toBe("mismatch");
    });

    it("auto-cashes when every safe tile is revealed", async () => {
      const p = pid();
      await fund(p, 100_000n);
      await mines.start(p, { currency: "BTC", amount: 1_000n, params: { mines: 23 }, requestId: rid() });
      const pos = await board(p);
      const safe = Array.from({ length: 25 }, (_, i) => i).filter((t) => !pos.includes(t));
      await mines.reveal(p, safe[0]);
      const end = await mines.reveal(p, safe[1]);
      expect(end.status).toBe("cashed");
      expect(end.payout).toBe(((1_000n * minesMultiplierBps(23, 2)) / 10_000n).toString());
      expect(await mines.current(p)).toBeNull();
    });

    it("one live game per player, idempotent start, nonce shared with instant bets", async () => {
      const p = pid();
      await fund(p, 100_000n);
      const before = (await bets.activeSeed(p)).nextNonce;
      const a = await mines.start(p, { currency: "BTC", amount: 1_000n, params: { mines: 3 }, requestId: "start-1" });
      expect(await mines.start(p, { currency: "BTC", amount: 1_000n, params: { mines: 3 }, requestId: "start-1" })).toEqual(a);
      await expect(mines.start(p, { currency: "BTC", amount: 1_000n, params: { mines: 3 }, requestId: rid() })).rejects.toThrow(/current mines game/);
      expect((await bets.activeSeed(p)).nextNonce).toBe(before + 1);
      await bets.place(p, { game: "dice", currency: "BTC", amount: 1_000n, params: { target: 5000, direction: "under" }, requestId: rid() });
      expect((await bets.activeSeed(p)).nextNonce).toBe(before + 2);
    });

    it("refuses a reveal that could pass the max-profit cap (stopping rule)", async () => {
      const p = pid();
      await fund(p, 10_000_000n);
      // 1,000,000 sats with 24 mines: one pick pays 24.25x, profit 23.25M > 2M cap.
      await expect(mines.start(p, { currency: "BTC", amount: 1_000_000n, params: { mines: 24 }, requestId: rid() })).rejects.toMatchObject({ code: "limit" });
      await mines.start(p, { currency: "BTC", amount: 1_000_000n, params: { mines: 1 }, requestId: rid() });
      const pos = await board(p);
      const safe = Array.from({ length: 25 }, (_, i) => i).filter((t) => !pos.includes(t));
      let refused = false;
      for (const t of safe) {
        const v = await mines.current(p);
        if (v!.nextMultiplierBps === null) {
          await expect(mines.reveal(p, t)).rejects.toMatchObject({ code: "limit" });
          refused = true;
          break;
        }
        await mines.reveal(p, t);
      }
      expect(refused).toBe(true);
      const out = await mines.cashOut(p);
      expect(BigInt(out.payout) - 1_000_000n).toBeLessThanOrEqual(2_000_000n);
      expect((await ledger.audit()).problems).toEqual([]);
    });
  });
}
