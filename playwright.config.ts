import { defineConfig } from "@playwright/test";

const port = 3111;
export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${port}`,
    viewport: { width: 1280, height: 900 },
    // Set CHROME_PATH to use an installed Chrome instead of Playwright's own download.
    launchOptions: process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {},
  },
  webServer: {
    command: `npx tsx scripts/e2e-prepare.ts && DATABASE_URL="$E2E_DATABASE_URL" PORT=${port} npx tsx src/server/main.ts`,
    url: `http://localhost:${port}`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
