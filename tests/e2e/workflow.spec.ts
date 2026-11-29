import { expect, test, type Page } from "@playwright/test";
import { newStaffPage } from "./helpers";

/**
 * The spec's 15-step acceptance workflow, driven through the real UI of the production build in
 * demonstration mode (embedded database, synthetic data, MOCK providers: nothing external is contacted).
 * Studio-side events (attendance sync, bookings, time passing) are simulated with the demo tools, which
 * write records exactly as a sync would and then run the real scheduler jobs.
 */
test.describe.configure({ mode: "serial" });
test.setTimeout(480_000);

const flash = (p: Page) => p.getByTestId("demo-flash");
const t0 = Date.now();
const log = (s: string) => console.log(`[e2e +${Math.round((Date.now() - t0) / 1000)}s] ${s}`);

test("staff, member, loyalty, redemption, quiet-class campaign, bonus stamps and analytics", async ({ browser }) => {
  const { page: staff } = await newStaffPage(browser);
  const memberContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const member = await memberContext.newPage();
  let rewardCode = "";
  let bonusBefore = 0;

  await test.step("1. Staff signs in to the management dashboard", async () => {
    log("1. Staff signs in to the management dashboard");
    await expect(staff.getByRole("heading", { name: "Overview" })).toBeVisible();
    await expect(staff.getByText("DEMONSTRATION DATA").first()).toBeVisible();
    const txt = await staff.getByRole("main").innerText();
    bonusBefore = Number(/([\d,]+) from bonus promotions/.exec(txt)?.[1].replace(/,/g, "") ?? "0");
  });

  let email = "";
  let last4 = "";
  await test.step("2a. A seeded member who is not yet enrolled is chosen", async () => {
    log("2a. A seeded member who is not yet enrolled is chosen");
    await staff.goto("/dashboard/demo");
    email = (await staff.getByTestId("cand-email").first().innerText()).trim();
    last4 = (await staff.getByTestId("cand-last4").first().innerText()).trim();
    expect(email).toMatch(/@example\.test$/);
    expect(last4).toMatch(/^\d{4}$/);
  });

  await test.step("2b. The member enrolls through the public page (identity check, generic response)", async () => {
    log("2b. The member enrolls through the public page (identity che");
    await member.goto("/enroll/oak-cliff-pilates-demo");
    await member.getByLabel("Email address").fill(email);
    await member.getByLabel("Last 4 digits of your phone number").fill(last4);
    await member.getByRole("checkbox").check();
    await member.getByRole("button", { name: "Email me a secure link" }).click();
    await expect(member.getByText(/If we found a matching record/i)).toBeVisible();
    // DEMO ONLY: the link that WOULD have been emailed is shown so the flow can be followed.
    const link = member.locator('a[href*="/member/access/"]').first();
    await expect(link).toBeVisible();
    await link.click();
    await member.waitForURL(/\/member$/);
    await expect(member.getByText(/stamps/i).first()).toBeVisible();
  });

  await test.step("3-4. The member attends classes; the attendance sync creates stamps", async () => {
    log("3-4. The member attends classes; the attendance sync creates");
    await staff.goto("/dashboard/demo");
    const form = staff.getByTestId("form-attend");
    await form.getByLabel("Enrolled member").selectOption({ index: 0 }); // most recently enrolled = our member
    await form.getByLabel("Classes attended").fill("5");
    await form.getByRole("button", { name: "Simulate attendance" }).click();
    await expect(flash(staff)).toContainText("Simulated 5 verified attendance");
  });

  await test.step("5-6. The member reaches the 5-stamp milestone and a reward becomes available", async () => {
    log("5-6. The member reaches the 5-stamp milestone and a reward b");
    await member.goto("/member/rewards");
    await expect(member.getByText(/grip socks/i).first()).toBeVisible();
    const code = member.locator("dt", { hasText: /^Code$/ }).locator("xpath=following-sibling::dd[1]").first();
    await expect(code).toBeVisible();
    rewardCode = (await code.innerText()).replace(/[^A-Z0-9]/gi, "");
    expect(rewardCode).toHaveLength(8);
  });

  await test.step("7. Front desk redeems the reward at the desk", async () => {
    log("7. Front desk redeems the reward at the desk");
    const { page: desk } = await newStaffPage(browser, "Demo Front Desk");
    await desk.goto("/dashboard/rewards");
    await desk.getByLabel(/Scan the QR code or type the short code/).fill(rewardCode.toLowerCase().replace(/(.{4})/, "$1-")); // sloppy typing is fine
    await desk.getByRole("button", { name: "Look up" }).click();
    await expect(desk.getByText(/grip socks/i).first()).toBeVisible();
    await expect(desk.getByLabel("Studio you are at")).not.toHaveValue(""); // front desk has one studio: preselected
    await desk.getByRole("button", { name: "Redeem now" }).click();
    await expect(desk.getByText(/Redeemed:/i)).toBeVisible();

    await test.step("8. A second redemption attempt is rejected", async () => {
    log("8. A second redemption attempt is rejected");
      await desk.goto("/dashboard/rewards");
      await desk.getByLabel(/Scan the QR code or type the short code/).fill(rewardCode);
      await desk.getByRole("button", { name: "Look up" }).click();
      await expect(desk.getByText(/already (been )?redeemed|redeemed/i).first()).toBeVisible();
      await expect(desk.getByRole("button", { name: "Redeem now" })).toHaveCount(0); // nothing left to redeem: no button is offered
    });
  });

  let campaignUrl = "";
  await test.step("9. The system identifies an underperforming class and drafts a campaign", async () => {
    log("9. The system identifies an underperforming class and drafts");
    await staff.goto("/dashboard/automations");
    await staff.getByRole("button", { name: /Run scheduler now/i }).click();
    await expect(staff.getByText(/ran|succeeded/i).first()).toBeVisible({ timeout: 120_000 });
    await staff.goto("/dashboard/campaigns");
    const draft = staff.locator('a[href^="/dashboard/campaigns/"]').filter({ hasText: /Quiet class/i }).first();
    await expect(draft).toBeVisible();
    campaignUrl = (await draft.getAttribute("href"))!;
  });

  await test.step("10-11. Administrator previews the eligible recipients and approves; delivery goes to the MOCK provider", async () => {
    log("10-11. Administrator previews the eligible recipients and ap");
    await staff.goto(campaignUrl);
    await staff.getByRole("button", { name: /(Build|Refresh) recipients/ }).click();
    await expect(staff.getByText(/eligible/i).first()).toBeVisible();
    await staff.getByRole("button", { name: "Approve" }).click();
    await expect(staff.getByRole("button", { name: "Queue and start" })).toBeVisible({ timeout: 60_000 });
    await staff.getByRole("button", { name: "Queue and start" }).click();
    await expect(staff.getByRole("button", { name: "Run delivery now" })).toBeVisible({ timeout: 60_000 });
    await staff.getByRole("button", { name: "Run delivery now" }).click();
    await expect(staff.getByText(/MOCK/).first()).toBeVisible();
  });

  await test.step("12. The mock communication provider received the campaign (recorded as sent, never delivered externally)", async () => {
    log("12. The mock communication provider received the campaign (r");
    await staff.goto(campaignUrl);
    const messages = staff.locator("table", { hasText: /Message|Status/ }).filter({ hasText: /sent/i }).first();
    await expect(messages).toBeVisible({ timeout: 60_000 });
    await expect(staff.getByText(/Nothing is delivered to any member|MOCK providers/i).first()).toBeVisible();
  });

  await test.step("13. An invited member books the promoted class, it is held, and they check in", async () => {
    log("13. An invited member books the promoted class, it is held, ");
    await staff.goto("/dashboard/demo");
    const book = staff.getByTestId("form-book");
    await expect(book.locator("select option").first()).not.toHaveText("None available", { timeout: 30_000 });
    await book.getByRole("button", { name: "Book" }).click();
    await expect(flash(staff)).toContainText("Simulated a booking");
    const held = staff.getByTestId("form-held");
    await expect(held.locator("select option").first()).not.toHaveText("None available");
    await held.getByRole("button", { name: "Class held + check-in" }).click();
    await expect(flash(staff)).toContainText("class being held");
  });

  await test.step("14. Bonus stamps were issued exactly once (overview counts bonus promotion stamps)", async () => {
    log("14. Bonus stamps were issued exactly once (overview counts b");
    await staff.goto("/dashboard");
    const txt = await staff.getByRole("main").innerText();
    const after = Number(/([\d,]+) from bonus promotions/.exec(txt)?.[1].replace(/,/g, "") ?? "0");
    expect(after - bonusBefore).toBe(1);
  });

  await test.step("15. Campaign analytics update: the direct booking is recorded and honestly labelled", async () => {
    log("15. Campaign analytics update: the direct booking is recorde");
    await staff.goto("/dashboard/demo");
    await staff.getByRole("button", { name: "Run scheduler" }).click(); // reconcile_campaign_attribution
    await expect(flash(staff)).toBeVisible();
    await staff.goto(campaignUrl);
    const body = await staff.getByRole("main").innerText();
    expect(body).toMatch(/direct/i);
    expect(body).toMatch(/not (proof|proven|guarantee)|Do not treat|estimate/i); // causality is never overstated
  });

  await memberContext.close();
});
