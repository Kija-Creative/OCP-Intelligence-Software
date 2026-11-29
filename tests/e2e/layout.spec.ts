import { expect, test } from "@playwright/test";
import { expectNoHorizontalOverflow, expectNoProductName, newStaffPage } from "./helpers";

/**
 * Responsive and rendering checks. Runs in the `desktop` project (1360 px) and the `mobile` project (Pixel 7).
 * Every route must render without an error boundary, expose an h1, and never scroll the page sideways
 * (wide tables scroll inside their own wrapper).
 */
const STAFF_ROUTES = [
  "/dashboard", "/dashboard/studios", "/dashboard/classes", "/dashboard/members", "/dashboard/retention", "/dashboard/loyalty",
  "/dashboard/loyalty/program", "/dashboard/rewards", "/dashboard/campaigns", "/dashboard/campaigns/new", "/dashboard/automations",
  "/dashboard/templates", "/dashboard/referrals", "/dashboard/revenue", "/dashboard/integrations", "/dashboard/reports",
  "/dashboard/reports/weekly", "/dashboard/reports/monthly", "/dashboard/settings", "/dashboard/demo",
];

const ERROR_TEXT = /Application error|Something went wrong|This page couldn.t load|Unhandled Runtime Error/i;

test.describe("staff dashboard", () => {
  test("every route renders, has a heading, and does not overflow horizontally", async ({ browser, viewport }) => {
    test.setTimeout(300_000);
    const context = await browser.newContext({ viewport: viewport ?? { width: 1360, height: 900 }, isMobile: (viewport?.width ?? 1360) < 600, hasTouch: (viewport?.width ?? 1360) < 600 });
    const { page } = await newStaffPage(browser); // sign in on a desktop context, then reuse the session at the project's size
    await context.addCookies(await page.context().cookies());
    const p = await context.newPage();
    for (const route of STAFF_ROUTES) {
      const res = await p.goto(route, { waitUntil: "load" });
      expect(res?.status(), route).toBe(200);
      await p.waitForLoadState("networkidle").catch(() => undefined);
      await expect(p.getByRole("heading", { level: 1 }).first(), route).toBeVisible();
      expect(await p.getByRole("main").innerText(), route).not.toMatch(ERROR_TEXT);
      await expectNoHorizontalOverflow(p, route);
      await expectNoProductName(p, route);
    }
  });

  test("the primary navigation is reachable on any screen size", async ({ browser, viewport }) => {
    const { page } = await newStaffPage(browser);
    const context = await browser.newContext({ viewport: viewport ?? { width: 1360, height: 900 } });
    await context.addCookies(await page.context().cookies());
    const p = await context.newPage();
    await p.goto("/dashboard");
    if ((viewport?.width ?? 1360) < 1024) await p.locator("summary").first().click(); // opens the CSS-only menu (<details>)
    await expect(p.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Classes" })).toBeVisible();
  });
});

test.describe("member portal and public pages", () => {
  test("demo member card, rewards, redeem, history, preferences and wallet render at this size", async ({ browser, viewport }) => {
    test.setTimeout(240_000);
    const context = await browser.newContext({ viewport: viewport ?? { width: 390, height: 844 } });
    const p = await context.newPage();
    await p.goto("/member/signed-out", { waitUntil: "commit", timeout: 180_000 });
    await p.getByRole("button", { name: "Open card" }).first().click({ timeout: 180_000 });
    await p.waitForURL(/\/member$/);
    await expectNoHorizontalOverflow(p, "/member");

    for (const route of ["/member", "/member/rewards", "/member/history", "/member/preferences", "/member/wallet"]) {
      const res = await p.goto(route, { waitUntil: "load" });
      expect(res?.status(), route).toBe(200);
      await p.waitForLoadState("networkidle").catch(() => undefined);
      expect(await p.getByRole("main").innerText(), route).not.toMatch(ERROR_TEXT);
      await expectNoHorizontalOverflow(p, route);
      await expectNoProductName(p, route);
    }
    // wallet is honest: nothing is presented as a live wallet pass without credentials
    await p.goto("/member/wallet");
    await expect(p.getByText(/preview/i).first()).toBeVisible();
    await expect(p.getByRole("button", { name: /Add to Apple Wallet/i }).or(p.getByRole("link", { name: /Add to Apple Wallet/i })).first()).toBeDisabled();
  });

  test("public enrollment page is lightweight, accessible and gives one generic answer", async ({ browser, viewport }) => {
    const context = await browser.newContext({ viewport: viewport ?? { width: 390, height: 844 } });
    const p = await context.newPage();
    await p.goto("/enroll/oak-cliff-pilates-demo");
    await expectNoHorizontalOverflow(p, "/enroll");
    await expectNoProductName(p, "/enroll");
    await expect(p.getByLabel("Email address")).toBeVisible();
    await p.getByLabel("Email address").fill("nobody.at.all@example.test");
    await p.getByLabel("Last 4 digits of your phone number").fill("0000");
    await p.getByRole("checkbox").check();
    await p.getByRole("button", { name: "Email me a secure link" }).click();
    await expect(p.getByText(/If we found a matching record/i)).toBeVisible();
    await expect(p.locator('a[href*="/member/access/"]')).toHaveCount(0); // no match => no link, and no different message
  });

  test("the home and sign-in pages show the studio, not the internal product name", async ({ page }) => {
    for (const route of ["/", "/login", "/member/signed-out"]) {
      await page.goto(route, { waitUntil: "commit", timeout: 180_000 });
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 180_000 });
      await expectNoProductName(page, route);
    }
    await page.goto("/login");
    await expect(page.getByRole("heading", { level: 1 })).toContainText(/sign in/i);
    await expect(page).toHaveTitle(/Oak Cliff Pilates/);
  });

  test("unknown or expired member links and private areas fail safely", async ({ page }) => {
    await page.goto("/member/access/not-a-real-token");
    await expect(page).toHaveURL(/signed-out/);
    const anon = await page.request.get("/dashboard", { maxRedirects: 0 });
    expect(anon.status()).toBe(307);
    expect((await page.request.get("/api/cron/tick")).status()).toBe(401); // scheduler needs its secret
    expect((await page.request.get("/api/unsubscribe")).status()).toBe(405); // state never changes on GET
    expect((await page.request.get("/api/reports/class-occupancy")).status()).toBe(401);
  });
});
