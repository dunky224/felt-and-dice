import { expect, test, type Page } from "@playwright/test";
import { settleDice } from "../src/games/dice.js";
import { settleCrash } from "../src/games/crash.js";

// One player for the whole file, created in the first test. Every payout below is recomputed
// with the real engine (src/games) from the server's own response and checked against the UI.
test.describe.configure({ mode: "serial" });

const EMAIL = `e2e-${Date.now()}@example.com`;
const PASSWORD = "correct horse battery";
let page: Page;

const balance = async () => Number((await page.locator("header .chipstack").innerText()).replace(/,/g, ""));

test.beforeAll(async ({ browser }) => { page = await (await browser.newContext()).newPage(); });
test.afterAll(async () => { await page.close(); });

test("age gate blocks under-18 sign-up", async () => {
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Display name").fill("Kid");
  await page.getByLabel("Email").fill("kid@example.com");
  const year = new Date().getFullYear() - 15;
  await page.getByLabel("Date of birth").fill(`${year}-06-01`);
  await page.getByLabel("Password (10 characters or more)").fill(PASSWORD);
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("alert")).toContainText("18 or over");
});

test("adult signs up, sees 18+ and play-money labels and 1,000 chips", async () => {
  await page.getByLabel("Display name").fill("Ace");
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Date of birth").fill("1990-05-01");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("Pull up a chair.")).toBeVisible();
  await expect(page.getByText("18+").first()).toBeVisible();
  await expect(page.getByText("Play money only")).toBeVisible();
  expect(await balance()).toBe(1000);
});

test("daily top-up adds 200 once", async () => {
  await page.getByRole("button", { name: "Claim top-up" }).click();
  await expect(page.getByRole("button", { name: "Claimed today" })).toBeDisabled();
  expect(await balance()).toBe(1200);
});

test("reminder can be chosen and persists", async () => {
  await page.locator("header select").selectOption("30");
  await page.reload();
  await expect(page.locator("header select")).toHaveValue("30");
  await page.locator("header select").selectOption("");
});

test("dice: ten rolls pay exactly what the engine says, and the header balance follows", async () => {
  await page.getByRole("button", { name: /^Dice/ }).click();
  for (let i = 0; i < 10; i++) {
    const before = await balance();
    const [res] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/api/dice/roll")),
      page.getByRole("button", { name: "Roll", exact: true }).click(),
    ]);
    const bet = res.request().postDataJSON();
    const out = await res.json();
    const expected = settleDice(bet, out.roll);
    expect(out.payout).toBe(expected.payout);
    expect(out.win).toBe(expected.win);
    await expect.poll(balance).toBe(before - bet.stake + expected.payout);
  }
  await expect(page.getByText("No rolls yet.")).toHaveCount(0);
});

test("dice: the odds shown are the server's odds", async () => {
  await page.getByRole("button", { name: "Roll over" }).click();
  const q = await page.request.get("/api/dice/quote?target=5000&direction=over").then((r) => r.json());
  expect(q.multiplierBps).toBe(19800);
  await expect(page.getByText("1.9800x")).toBeVisible();
});

test("crash: a cash-out pays stake x the multiplier the server recorded", async () => {
  await page.getByRole("button", { name: "Felt & Dice" }).click();
  await page.getByRole("button", { name: /^Crash/ }).click();
  const before = await balance();
  await page.getByRole("button", { name: "Start round" }).click();
  await expect(page.getByRole("button", { name: "Cash out" })).toBeEnabled({ timeout: 10_000 }).catch(() => undefined);
  const co = page.getByRole("button", { name: "Cash out" });
  if (await co.isEnabled()) {
    const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/crash/cashout")), co.click()]);
    const out = await res.json();
    if (out.status === "cashed_out") {
      const expected = settleCrash({ stake: 50, cashoutAt: out.cashedOutAt }, out.crashPoint);
      expect(out.payout).toBe(expected.payout);
      await expect.poll(balance).toBe(before - 50 + expected.payout);
    } else {
      expect(out.status).toBe("crashed");
      await expect.poll(balance).toBe(before - 50);
    }
  } else {
    await expect(page.getByText(/Round ended at/)).toBeVisible({ timeout: 15_000 });
    await expect.poll(balance).toBe(before - 50);
  }
  await expect(page.getByRole("button", { name: "Start round" })).toBeEnabled({ timeout: 15_000 });
});

test("blackjack: a settled hand pays exactly stake-based payouts; odd bets get the even-bet nudge", async () => {
  await page.getByRole("button", { name: "Felt & Dice" }).click();
  await page.getByRole("button", { name: /^Blackjack/ }).click();
  await page.getByLabel("Custom bet in chips").fill("11");
  await expect(page.getByRole("note")).toContainText("Even bets work best");
  await page.getByRole("button", { name: "Make it 12" }).click();
  await expect(page.getByLabel("Custom bet in chips")).toHaveValue("12");
  await expect(page.getByRole("note")).toHaveCount(0);

  for (let i = 0; i < 5; i++) {
    const before = await balance();
    const [deal] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/blackjack/deal")), page.getByRole("button", { name: "Deal" }).click()]);
    let v = await deal.json();
    while (v.phase === "player") {
      const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/blackjack/action")), page.getByRole("button", { name: "Stand" }).click()]);
      v = await res.json();
    }
    const expectedByOutcome: Record<string, (s: number) => number> = { blackjack: (s) => s + Math.floor((s * 3) / 2), win: (s) => s * 2, push: (s) => s, lose: () => 0, bust: () => 0 };
    let paid = 0, staked = 0;
    for (const h of v.hands) { expect(h.payout).toBe(expectedByOutcome[h.outcome]!(h.stake)); paid += h.payout; staked += h.stake; }
    expect(staked).toBe(12);
    await expect.poll(balance).toBe(before - staked + paid);
  }
});

test("account: export downloads data, wrong password cannot delete, right password deletes", async () => {
  await page.getByRole("button", { name: "Account" }).click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download my data" }).click()]);
  expect(download.suggestedFilename()).toBe("felt-and-dice-data.json");
  await page.getByRole("button", { name: "Delete my account…" }).click();
  await page.getByLabel("Enter your password to confirm").fill("wrong password!");
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await expect(page.getByRole("status")).toContainText("incorrect");
  await page.getByLabel("Enter your password to confirm").fill(PASSWORD);
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back." })).toBeVisible();
});

test("mobile layout has no horizontal scroll on the sign-in screen", async () => {
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});
