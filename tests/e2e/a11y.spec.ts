import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { newStaffPage } from "./helpers";

/**
 * Automated WCAG 2.1 A/AA checks (axe-core) on every staff route, the member portal and the public pages.
 * Automated rules catch roughly a third of accessibility problems (contrast, names, labels, landmarks,
 * heading order, ARIA misuse); they do not replace a manual keyboard / screen-reader pass.
 */
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

const STAFF_ROUTES = [
  "/dashboard", "/dashboard/studios", "/dashboard/classes", "/dashboard/members", "/dashboard/retention", "/dashboard/loyalty",
  "/dashboard/loyalty/program", "/dashboard/rewards", "/dashboard/campaigns", "/dashboard/campaigns/new", "/dashboard/automations",
  "/dashboard/templates", "/dashboard/referrals", "/dashboard/revenue", "/dashboard/integrations", "/dashboard/reports",
  "/dashboard/reports/weekly", "/dashboard/reports/monthly", "/dashboard/settings", "/dashboard/demo",
];

async function violations(page: Page, route: string) {
  const r = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return r.violations.map((v) => ({
    route, rule: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length,
    sample: v.nodes.slice(0, 3).map((n) => n.target.join(" ")),
  }));
}

test.describe("accessibility (axe-core, WCAG 2.1 A/AA)", () => {
  test("staff dashboard routes", async ({ browser, viewport }) => {
    test.setTimeout(300_000);
    const { page: signedIn } = await newStaffPage(browser); // sign in on a desktop context, then reuse the session at the project's size
    const context = await browser.newContext({ viewport: viewport ?? { width: 1360, height: 900 }, isMobile: (viewport?.width ?? 1360) < 600, hasTouch: (viewport?.width ?? 1360) < 600 });
    await context.addCookies(await signedIn.context().cookies());
    const page = await context.newPage();
    const found: Awaited<ReturnType<typeof violations>> = [];
    for (const route of STAFF_ROUTES) {
      await page.goto(route, { waitUntil: "load" });
      await page.waitForLoadState("networkidle").catch(() => undefined);
      found.push(...(await violations(page, route)));
    }
    expect(found, JSON.stringify(found, null, 2)).toEqual([]);
  });

  test("member portal and public pages", async ({ browser }) => {
    test.setTimeout(240_000);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p = await context.newPage();
    const found: Awaited<ReturnType<typeof violations>> = [];
    await p.goto("/member/signed-out", { waitUntil: "commit", timeout: 180_000 });
    await p.waitForLoadState("networkidle").catch(() => undefined);
    found.push(...(await violations(p, "/member/signed-out")));
    await p.getByRole("button", { name: "Open card" }).first().click({ timeout: 180_000 });
    await p.waitForURL(/\/member$/);
    for (const route of ["/member", "/member/rewards", "/member/history", "/member/preferences", "/member/wallet"]) {
      await p.goto(route, { waitUntil: "load" });
      await p.waitForLoadState("networkidle").catch(() => undefined);
      found.push(...(await violations(p, route)));
    }
    await p.goto("/enroll/oak-cliff-pilates-demo");
    found.push(...(await violations(p, "/enroll/oak-cliff-pilates-demo")));
    await p.goto("/login");
    found.push(...(await violations(p, "/login")));
    expect(found, JSON.stringify(found, null, 2)).toEqual([]);
  });
});
