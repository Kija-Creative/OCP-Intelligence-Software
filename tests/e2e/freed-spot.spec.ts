import { expect, test } from "@playwright/test";
import { newStaffPage } from "./helpers";

/**
 * A member cancels late (simulated in the demonstration tools): the scheduler drafts a freed-spot offer that WAITS for approval.
 * Nothing is sent, and the setting that would send it automatically is off by default.
 */
test("a late cancellation produces a freed-spot offer awaiting approval", async ({ browser }) => {
  test.setTimeout(240_000);
  const { page } = await newStaffPage(browser);

  await page.goto("/dashboard/demo");
  const select = page.locator("#lc");
  await expect(select).toBeEnabled();
  await page.getByRole("button", { name: "Simulate late cancellation" }).click();
  await expect(page.getByTestId("demo-flash")).toContainText(/late cancellation/i);

  await page.goto("/dashboard/campaigns");
  const row = page.getByRole("row", { name: /Spot opened/ }).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText("Awaiting approval");
  await expect(row).toContainText("Auto-drafted");
  await expect(row).toContainText("Freed spot");

  // automatic sending is an explicit administrator choice and starts OFF
  await page.goto("/dashboard/settings");
  await expect(page.getByLabel("Send offers without waiting for approval")).not.toBeChecked();
});
