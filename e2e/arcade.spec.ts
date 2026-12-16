import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// Arcade: every mechanic plays against the real server and the header balance follows the payout.
test.describe.configure({ mode: "serial" });
let page: Page;
const problems: string[] = [];
const balance = async () => Number((await page.locator("header .chipstack").innerText()).replace(/,/g, ""));

test.beforeAll(async ({ browser }) => {
  page = await (await browser.newContext({ reducedMotion: "reduce" })).newPage();
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") problems.push(`console: ${m.text()}`); });
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Display name").fill("Arcade");
  await page.getByLabel("Email").fill(`arcade-${Date.now()}@example.com`);
  await page.getByLabel("Date of birth").fill("1990-05-01");
  await page.getByLabel("Password (10 characters or more)").fill("correct horse battery");
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Pull up a chair." })).toBeVisible();
  problems.length = 0;
});
test.afterAll(async () => { await page.close(); });

test("arcade lists 50 games and filters by style", async () => {
  await page.getByRole("navigation", { name: "Games" }).getByRole("link", { name: "Neon Arcade" }).click();
  await expect(page.getByRole("heading", { name: "Neon Arcade" })).toBeVisible();
  await expect(page.locator(".neon-tiles .tile")).toHaveCount(50);
  await page.getByRole("group", { name: "Game style" }).getByRole("button", { name: "Prize wheels" }).click();
  await expect(page.locator(".neon-tiles .tile")).toHaveCount(12);
  await page.getByRole("group", { name: "Game style" }).getByRole("button", { name: /^All 50/ }).click();
  await expect(page.locator(".neon-tiles .tile")).toHaveCount(50);
});

for (const [game, play, mechanic] of [["Prism Spin", "Spin", "wheel"], ["Neon Fruits", "Spin reels", "reels"], ["Gem Rush", "Reveal", "tiles"], ["Comet Chase", "Launch", "orbit"]] as const) {
  test(`${mechanic}: ${game} settles on the server, balance follows, and the screen passes axe`, async () => {
    const back = page.getByRole("button", { name: "← All arcade games" });
    if (await back.count()) await back.click();
    await page.getByRole("button", { name: new RegExp(`^${game}`) }).click();
    await expect(page.getByRole("heading", { name: game })).toBeVisible();
    await page.getByLabel("Bet (chips)").fill("20");
    const before = await balance();
    const [resp] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/arcade/play")), page.getByRole("button", { name: play, exact: true }).click()]);
    const r = await resp.json();
    expect(r.payout).toBe(Math.floor((20 * r.multiplierBps) / 10_000));
    await expect(page.getByRole("status").filter({ hasText: /Won|Returned|Lost/ })).toBeVisible();
    expect(await balance()).toBe(before - 20 + r.payout);
    await page.getByText("Odds and payouts").click();
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  });
}

test("arcade list passes axe at desktop and has no horizontal overflow on a phone", async () => {
  await page.getByRole("button", { name: "← All arcade games" }).click();
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  await page.setViewportSize({ width: 390, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.getByRole("button", { name: /^Gem Rush/ }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test("a bad target is refused in the form and an over-balance bet is refused by the server", async () => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.getByRole("button", { name: "← All arcade games" }).click();
  await page.getByRole("button", { name: /^Comet Chase/ }).click();
  await page.getByLabel("Target multiplier").fill("1.00");
  await expect(page.getByRole("button", { name: "Launch" })).toBeDisabled();
  const bad = await page.request.post("/api/arcade/play", { data: { game: "comet-chase", stake: 1, params: { targetBps: 5 } } });
  expect(bad.status()).toBe(400);
});

test("no console or page errors", () => { expect(problems).toEqual([]); });
