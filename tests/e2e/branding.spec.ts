import { expect, type Page, test } from "@playwright/test";
import { newStaffPage } from "./helpers";

/**
 * The studio's logo is configured in Settings → Branding. A safe reference replaces the plain-text name mark in the
 * staff dashboard; anything that is not a /brand/ file or an https address is rejected. The test restores the setting.
 */
const LOGO = "https://logo.example.test/ocp.png";

async function openSettings(page: Page, expectedLogo: string) {
  await page.goto("/dashboard/settings");
  // The form fills its fields on hydration: typing before that is overwritten by the stored value, so wait for it.
  await expect(page.getByLabel("Logo", { exact: true })).toHaveValue(expectedLogo);
}

test("a configured logo replaces the name mark, and unsafe values are rejected", async ({ browser }) => {
  test.setTimeout(240_000);
  const { page } = await newStaffPage(browser);
  const save = () => page.getByRole("button", { name: "Save branding" }).click();
  const logo = () => page.getByLabel("Logo", { exact: true });
  let set = false;
  try {
    await openSettings(page, "");
    await logo().fill("javascript:alert(1)");
    await save();
    await expect(page.getByText(/Use \/brand\/your-logo\.svg/)).toBeVisible();

    await logo().fill(LOGO);
    await save();
    await expect(page.getByText("Branding saved.").first()).toBeVisible();
    set = true;

    await page.goto("/dashboard");
    await expect(page.locator("aside img[alt='Oak Cliff Pilates']").first()).toHaveAttribute("src", LOGO);
  } finally {
    if (set) {
      await openSettings(page, LOGO);
      await logo().fill("");
      await save();
      await expect(page.getByText("Branding saved.").first()).toBeVisible();
    }
  }
  await page.goto("/dashboard");
  await expect(page.locator("aside img")).toHaveCount(0);
});
