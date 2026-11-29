import { defineConfig, devices } from "@playwright/test";

const PORT = 3100;

/**
 * End-to-end tests run against the PRODUCTION build in demonstration mode (embedded database,
 * synthetic data, mock providers). Nothing here can contact a real service. Run `npm run build` first.
 * Desktop and mobile layouts are both exercised.
 */
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 240_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1, // one shared demo database
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`, trace: "off", screenshot: "off",
    // Playwright actions have NO timeout by default: a missing element would hang until the whole test times out.
    actionTimeout: 30_000, navigationTimeout: 60_000,
    // Optional: use an already-installed Chromium (e.g. PW_CHROMIUM_PATH=/opt/pw-browsers/chromium-1243/chrome-linux64/chrome) when the
    // browser build bundled with this Playwright version is not installed. CI runs `npx playwright install` and leaves this unset.
    launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH, args: ["--no-sandbox"] } : {},
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1360, height: 900 } } },
    { name: "mobile", use: { ...devices["Pixel 7"] }, testMatch: /(layout|a11y)\.spec\.ts/ },
  ],
  webServer: {
    command: `npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}/api/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      DEMO_MODE: "true",
      ALLOW_DEMO_RESET: "true",
      CRON_SECRET: "e2e-cron-secret-0123456789abcdef0123456789",
      APP_ENCRYPTION_KEY: "e2e-encryption-key-0123456789abcdef0123456789",
      NEXT_PUBLIC_APP_URL: `http://localhost:${PORT}`,
      LOG_LEVEL: "error",
    },
  },
});
