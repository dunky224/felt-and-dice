import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import type { Pool } from "pg";
import { AccountService, DAILY_TOP_UP, STARTING_BALANCE } from "../accounts/service.js";
import { AccountError } from "../accounts/types.js";
import { PlayError, type PlayService } from "./play.js";
import { arcadeInfo } from "../games/arcade/index.js";
import { handleV1, type V1Deps } from "./v1.js";

const COOKIE = "fd_session";
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff": "font/woff", ".woff2": "font/woff2", ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon",
};

export interface AppDeps {
  pool: Pool;
  accounts: AccountService;
  play: PlayService;
  /** Directory with the built web app, served for non-API paths. */
  staticDir?: string;
  secureCookies?: boolean;
  /** Real-money API on the Vellum money layer. Authentication is filled in from the session cookie. */
  v1?: Omit<V1Deps, "authenticate">;
}

const arcadeGames = arcadeInfo();

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const ACCOUNT_STATUS: Record<string, number> = {
  underage: 403, invalid_email: 400, weak_password: 400, invalid_dob: 400, email_taken: 409,
  invalid_credentials: 401, locked: 429, invalid_token: 400, invalid_session: 401, already_claimed: 409, invalid_setting: 400,
};
const PLAY_STATUS: Record<string, number> = { bad_request: 400, insufficient_chips: 400, round_in_progress: 409, no_round: 404 };

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 16_384) throw new HttpError(413, "too_large", "Request too large.");
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch { throw new HttpError(400, "bad_json", "Invalid JSON."); }
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string") throw new HttpError(400, "bad_request", `${name} is required.`);
  return v;
};

function cookieToken(req: IncomingMessage): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return null;
}

export function createApp(deps: AppDeps): Server {
  const { accounts, play, pool } = deps;
  const setCookie = (res: ServerResponse, token: string | null) => {
    const attrs = `Path=/; HttpOnly; SameSite=Strict${deps.secureCookies ? "; Secure" : ""}`;
    res.setHeader("Set-Cookie", token ? `${COOKIE}=${token}; Max-Age=${30 * 24 * 3600}; ${attrs}` : `${COOKIE}=; Max-Age=0; ${attrs}`);
  };
  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  };

  async function me(accountId: string) {
    const bal = await pool.query("SELECT b.balance FROM ledger_balances b JOIN ledger_accounts a ON a.id = b.account_id WHERE a.owner_ref = $1", [accountId]);
    const a = await pool.query("SELECT display_name, reminder_minutes, to_char(last_daily_topup_day,'YYYY-MM-DD') AS d FROM accounts WHERE id = $1", [accountId]);
    return {
      accountId,
      displayName: a.rows[0].display_name as string,
      balance: bal.rowCount ? Number(bal.rows[0].balance) : 0,
      dailyTopUp: { amount: DAILY_TOP_UP, claimedToday: a.rows[0].d === new Date().toISOString().slice(0, 10) },
      startingBalance: STARTING_BALANCE,
      reminderMinutes: (a.rows[0].reminder_minutes as number | null) ?? null,
    };
  }

  async function route(req: IncomingMessage, res: ServerResponse, path: string) {
    const m = req.method ?? "GET";
    // State-changing requests must be JSON and same-origin (SameSite=Strict cookies cover the rest).
    if (m !== "GET" && !(req.headers["content-type"] ?? "").startsWith("application/json") && Number(req.headers["content-length"] ?? 0) > 0) {
      throw new HttpError(415, "bad_content_type", "Send JSON.");
    }
    const token = cookieToken(req);
    const authed = async () => {
      if (!token) throw new AccountError("invalid_session", "Please log in.");
      return accounts.authenticate(token);
    };
    if (deps.v1 && path.startsWith("/api/v1/") && (await handleV1({ ...deps.v1, authenticate: authed }, req, res, path, send, readJson))) return;

    if (m === "POST" && path === "/api/signup") {
      const b = await readJson(req);
      const { accountId } = await accounts.signUp({ email: str(b.email, "email"), password: str(b.password, "password"), displayName: str(b.displayName, "displayName"), dateOfBirth: str(b.dateOfBirth, "dateOfBirth") });
      const s = await accounts.logIn(str(b.email, "email"), str(b.password, "password"));
      setCookie(res, s.token);
      return send(res, 201, await me(accountId), { "Set-Cookie": res.getHeader("Set-Cookie") as string });
    }
    if (m === "POST" && path === "/api/login") {
      const b = await readJson(req);
      const s = await accounts.logIn(str(b.email, "email"), str(b.password, "password"));
      setCookie(res, s.token);
      return send(res, 200, await me(s.accountId), { "Set-Cookie": res.getHeader("Set-Cookie") as string });
    }
    if (m === "POST" && path === "/api/logout") {
      if (token) await accounts.logOut(token);
      setCookie(res, null);
      return send(res, 200, { ok: true }, { "Set-Cookie": res.getHeader("Set-Cookie") as string });
    }
    if (m === "POST" && path === "/api/password-reset/request") {
      await accounts.requestPasswordReset(str((await readJson(req)).email, "email"));
      return send(res, 200, { ok: true });
    }
    if (m === "POST" && path === "/api/password-reset/confirm") {
      const b = await readJson(req);
      await accounts.resetPassword(str(b.token, "token"), str(b.password, "password"));
      return send(res, 200, { ok: true });
    }

    const id = await authed();
    if (m === "GET" && path === "/api/me") return send(res, 200, await me(id));
    if (m === "POST" && path === "/api/topup") { const r = await accounts.claimDailyTopUp(id); return send(res, 200, { ...r, ...(await me(id)) }); }
    if (m === "POST" && path === "/api/heartbeat") { await accounts.heartbeat(token!); return send(res, 200, { ...(await accounts.getPlayTime(token!)), reminder: await accounts.checkReminder(token!) }); }
    if (m === "POST" && path === "/api/reminder") {
      const b = await readJson(req);
      await accounts.setReminder(id, b.minutes === null ? null : (b.minutes as number));
      return send(res, 200, await accounts.checkReminder(token!));
    }
    if (m === "POST" && path === "/api/reminder/ack") { await accounts.acknowledgeReminder(id); return send(res, 200, await accounts.checkReminder(token!)); }
    if (m === "GET" && path === "/api/account/export") {
      return send(res, 200, await accounts.exportData(id), { "Content-Disposition": 'attachment; filename="felt-and-dice-data.json"' });
    }
    if (m === "POST" && path === "/api/account/delete") {
      await accounts.deleteAccount(id, str((await readJson(req)).password, "password"));
      setCookie(res, null);
      return send(res, 200, { ok: true }, { "Set-Cookie": res.getHeader("Set-Cookie") as string });
    }

    if (m === "POST" && path === "/api/dice/roll") return send(res, 200, await play.rollDice(id, await readJson(req) as never));
    if (m === "GET" && path === "/api/dice/quote") {
      const u = new URL(req.url ?? "", "http://x");
      const target = Number(u.searchParams.get("target")), dir = u.searchParams.get("direction");
      if (!Number.isInteger(target) || (dir !== "under" && dir !== "over")) throw new HttpError(400, "bad_request", "target and direction required.");
      return send(res, 200, play.diceQuote(target, dir));
    }
    if (m === "GET" && path === "/api/arcade/games") return send(res, 200, arcadeGames);
    if (m === "POST" && path === "/api/arcade/play") { const b = await readJson(req); return send(res, 200, await play.playArcade(id, { game: b.game, stake: b.stake, params: b.params })); }
    if (m === "POST" && path === "/api/crash/start") return send(res, 200, await play.startCrash(id, (await readJson(req)).stake));
    if (m === "GET" && path === "/api/crash/state") return send(res, 200, await play.crashState(id));
    if (m === "POST" && path === "/api/crash/cashout") return send(res, 200, await play.cashOutCrash(id));
    if (m === "POST" && path === "/api/blackjack/deal") return send(res, 200, await play.dealBlackjack(id, (await readJson(req)).stake));
    if (m === "GET" && path === "/api/blackjack/state") return send(res, 200, await play.blackjackState(id));
    if (m === "POST" && path === "/api/blackjack/action") return send(res, 200, await play.blackjackAction(id, (await readJson(req)).action));

    throw new HttpError(404, "not_found", "Not found.");
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, path: string) {
    const root = deps.staticDir;
    if (!root || !existsSync(root)) { res.writeHead(404).end("Not found"); return; }
    // The public verifier is its own page, outside the app shell.
    if (path === "/verify" || /^\/verify\/[0-9a-f]{20}$/.test(path)) path = "/verify.html";
    let file = join(root, normalize(path).replace(/^(\.\.[/\\])+/, ""));
    if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html");
    res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream", "Cache-Control": file.endsWith(".html") ? "no-cache" : "public, max-age=31536000, immutable" });
    createReadStream(file).pipe(res);
  }

  return createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    if (!path.startsWith("/api/")) return serveStatic(req, res, path);
    try {
      await route(req, res, path);
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message });
      if (e instanceof AccountError) return send(res, ACCOUNT_STATUS[e.code] ?? 400, { error: e.code, message: e.message });
      if (e instanceof PlayError) return send(res, PLAY_STATUS[e.code] ?? 400, { error: e.code, message: e.message });
      console.error(e);
      send(res, 500, { error: "server_error", message: "Something went wrong." });
    }
  });
}
