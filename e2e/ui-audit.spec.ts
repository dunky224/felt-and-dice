import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// UI audit: every screen at desktop and phone width. Checks console errors, horizontal overflow,
// sidebar navigation, the always-visible age and play-time labels, and axe accessibility rules.
test.describe.configure({ mode: "serial" });

const SCREENS = ["Lobby", "Blackjack", "Crash", "Dice", "Neon Arcade", "Your account"] as const;
let page: Page;
const problems: string[] = [];

test.beforeAll(async ({ browser }) => {
  page = await (await browser.newContext()).newPage();
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") problems.push(`console: ${m.text()}`); });
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Display name").fill("Audit");
  await page.getByLabel("Email").fill(`audit-${Date.now()}@example.com`);
  await page.getByLabel("Date of birth").fill("1990-05-01");
  await page.getByLabel("Password (10 characters or more)").fill("correct horse battery");
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Pull up a chair." })).toBeVisible();
  problems.length = 0; // the signed-out /api/me probe legitimately answers 401 before sign-in
});
test.afterAll(async () => { await page.close(); });

const open = (name: string) => page.getByRole("navigation", { name: "Games" }).getByRole("link", { name }).click();

for (const [label, size] of [["desktop", { width: 1280, height: 860 }], ["phone", { width: 390, height: 800 }]] as const) {
  for (const name of SCREENS) {
    test(`${label}: ${name} has no overflow, shows 18+ and play time, passes axe`, async () => {
      await page.setViewportSize(size);
      await open(name);
      await expect(page.getByRole("link", { name, exact: true })).toHaveAttribute("aria-current", "page");
      await expect(page.locator(".badge18")).toBeVisible();
      await expect(page.getByText("Play money only")).toBeVisible();
      await expect(page.getByText(/Played/)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
    });
  }
}

test("keyboard: tab reaches the sidebar links and Enter navigates", async () => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await open("Lobby");
  await page.getByRole("link", { name: "Dice", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Dice" })).toBeVisible();
});

test("session reminder banner keeps play time and offers a break", async () => {
  await page.route("**/api/heartbeat", (r) => r.fulfill({ json: { currentSessionMs: 61 * 60000, todayMs: 61 * 60000, reminder: { due: true, message: "You have been playing for 61 minutes. Good time for a break." } } }));
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("61 minutes");
  await expect(page.getByText(/61 min/).first()).toBeVisible();
  await page.getByRole("button", { name: "Keep playing" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.unroute("**/api/heartbeat");
});

test("no console or page errors across the audit", () => {
  expect(problems).toEqual([]);
});
