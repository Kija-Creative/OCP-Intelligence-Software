import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

/** Signs in through the real login screen as a seeded demo account (demonstration mode only). */
export async function signInAs(page: Page, name: string): Promise<void> {
  await page.goto("/login", { waitUntil: "commit", timeout: 180_000 }); // first request seeds the demo dataset (~30 s)
  await page.locator("li", { hasText: name }).getByRole("button", { name: "Sign in" }).click({ timeout: 180_000 });
  await page.waitForURL(/\/dashboard/, { timeout: 120_000 });
}

export async function newStaffPage(browser: Browser, name = "Demo Owner"): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const page = await context.newPage();
  page.on("dialog", (d) => void d.accept()); // confirm() prompts on queue / cancel actions
  await signInAs(page, name);
  return { page, context };
}

/** No horizontal page scroll (tables scroll inside their own wrapper). */
export async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(overflow.sw, `${label}: page is wider than the viewport (${overflow.sw} > ${overflow.cw})`).toBeLessThanOrEqual(overflow.cw + 1);
}
