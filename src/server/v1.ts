/**
 * /api/v1: real-money endpoints on the Vellum money layer (seeds, bets, balances, public bet lookup).
 * Authentication is injected so this router doesn't depend on the session implementation.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CrashEngine } from "../bets/crash.js";
import type { MinesService } from "../bets/mines.js";
import { BetError, type BetService } from "../bets/service.js";
import { MoneyLedger } from "../money/ledger.js";
import { CURRENCIES } from "../money/units.js";
import { WithdrawalError, type WithdrawalService } from "../wallet/withdrawals.js";

export interface V1Deps {
  bets: BetService;
  ledger: MoneyLedger;
  crash: CrashEngine;
  mines: MinesService;
  withdrawals: WithdrawalService;
  /** Resolve the caller's player id or throw (the caller maps the error to 401). */
  authenticate(req: IncomingMessage): Promise<string>;
}

type Send = (res: ServerResponse, status: number, body: unknown) => void;
type ReadJson = (req: IncomingMessage) => Promise<Record<string, unknown>>;

const BET_STATUS: Record<BetError["code"], number> = { bad_request: 400, limit: 422, insufficient_funds: 402 };
const WITHDRAWAL_STATUS: Record<WithdrawalError["code"], number> = {
  bad_request: 400, insufficient_funds: 402, held: 403, not_found: 404, conflict: 409, unavailable: 503,
};

/** Handle a /api/v1 request. Returns false if no route matched. */
export async function handleV1(deps: V1Deps, req: IncomingMessage, res: ServerResponse, path: string, send: Send, readJson: ReadJson): Promise<boolean> {
  const m = req.method ?? "GET";
  try {
    // Public: anyone can fetch any bet to verify it.
    const pub = /^\/api\/v1\/bets\/([0-9a-f]{20})$/.exec(path);
    if (m === "GET" && pub) {
      const bet = await deps.bets.get(pub[1]!);
      if (!bet) send(res, 404, { error: "not_found", message: "No bet with that id." });
      else send(res, 200, bet);
      return true;
    }
    if (m === "GET" && path === "/api/v1/crash") {
      send(res, 200, await deps.crash.publicState());
      return true;
    }
    if (!path.startsWith("/api/v1/")) return false;

    const player = await deps.authenticate(req);
    if (m === "GET" && path === "/api/v1/balances") {
      const out: Record<string, string> = {};
      for (const c of CURRENCIES) out[c] = (await deps.ledger.balance({ player }, c)).toString();
      send(res, 200, out);
      return true;
    }
    if (m === "GET" && path === "/api/v1/fairness") {
      send(res, 200, await deps.bets.activeSeed(player));
      return true;
    }
    if (m === "POST" && path === "/api/v1/fairness/rotate") {
      const b = await readJson(req);
      if (b.clientSeed !== undefined && typeof b.clientSeed !== "string") throw new BetError("bad_request", "clientSeed must be a string");
      send(res, 200, await deps.bets.rotate(player, b.clientSeed as string | undefined));
      return true;
    }
    if (m === "GET" && path === "/api/v1/crash/me") {
      send(res, 200, { bet: await deps.crash.myBet(player) });
      return true;
    }
    if (m === "POST" && path === "/api/v1/crash/bet") {
      const b = await readJson(req);
      send(res, 200, { bet: await deps.crash.placeBet(player, { currency: String(b.currency), amount: amountOf(b), autoCashout: b.autoCashout, requestId: String(b.requestId ?? "") }) });
      return true;
    }
    if (m === "POST" && path === "/api/v1/crash/cashout") {
      send(res, 200, { bet: await deps.crash.cashOut(player) });
      return true;
    }
    if (m === "GET" && path === "/api/v1/mines") {
      send(res, 200, { game: await deps.mines.current(player) });
      return true;
    }
    if (m === "POST" && path === "/api/v1/mines/start") {
      const b = await readJson(req);
      send(res, 200, { game: await deps.mines.start(player, { currency: String(b.currency), amount: amountOf(b), params: b.params, requestId: String(b.requestId ?? "") }) });
      return true;
    }
    if (m === "POST" && path === "/api/v1/mines/reveal") {
      send(res, 200, { game: await deps.mines.reveal(player, (await readJson(req)).tile) });
      return true;
    }
    if (m === "POST" && path === "/api/v1/mines/cashout") {
      send(res, 200, { game: await deps.mines.cashOut(player) });
      return true;
    }
    if (m === "GET" && path === "/api/v1/bets") {
      send(res, 200, await deps.bets.history(player));
      return true;
    }
    if (m === "POST" && path === "/api/v1/bets") {
      const b = await readJson(req);
      const bet = await deps.bets.place(player, {
        game: String(b.game), currency: String(b.currency), amount: amountOf(b), params: b.params, requestId: String(b.requestId ?? ""),
      });
      const balance = (await deps.ledger.balance({ player }, bet.currency as (typeof CURRENCIES)[number])).toString();
      send(res, 200, { bet, balance });
      return true;
    }
    if (m === "GET" && path === "/api/v1/withdrawals") {
      send(res, 200, await deps.withdrawals.list(player));
      return true;
    }
    if (m === "GET" && path === "/api/v1/withdrawals/quote") {
      const q = new URL(req.url ?? "/", "http://x").searchParams;
      send(res, 200, await deps.withdrawals.quote(q.get("currency") ?? "", q.get("rail") ?? undefined));
      return true;
    }
    if (m === "POST" && path === "/api/v1/withdrawals") {
      const b = await readJson(req);
      const amount = b.amount === undefined || b.amount === null ? undefined : withdrawalAmount(b.amount);
      send(res, 200, await deps.withdrawals.request(player, {
        currency: String(b.currency ?? ""), rail: typeof b.rail === "string" ? b.rail : undefined, destination: String(b.destination ?? ""),
        amount, requestId: String(b.requestId ?? ""),
      }));
      return true;
    }
    const cancel = /^\/api\/v1\/withdrawals\/([0-9a-f]{20})\/cancel$/.exec(path);
    if (m === "POST" && cancel) {
      send(res, 200, await deps.withdrawals.cancel(player, cancel[1]!));
      return true;
    }
    send(res, 404, { error: "not_found", message: "Not found." });
    return true;
  } catch (e) {
    if (e instanceof WithdrawalError) {
      send(res, WITHDRAWAL_STATUS[e.code], { error: e.code, message: e.message });
      return true;
    }
    if (e instanceof BetError) {
      send(res, BET_STATUS[e.code], { error: e.code, message: e.message });
      return true;
    }
    throw e;
  }
}

function withdrawalAmount(v: unknown): bigint {
  if (typeof v !== "string" || !/^\d{1,30}$/.test(v)) throw new WithdrawalError("bad_request", "amount must be a string of minor units, e.g. \"100000\"");
  return BigInt(v);
}

function amountOf(b: Record<string, unknown>): bigint {
  if (typeof b.amount !== "string" || !/^\d{1,30}$/.test(b.amount)) throw new BetError("bad_request", "amount must be a string of minor units, e.g. \"1000\"");
  return BigInt(b.amount);
}
