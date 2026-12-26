import { expect, type Page } from "@playwright/test";
import { liveOrigin } from "./runtime.js";

/** An idle account can receive its invitation while another session is active. */
export async function deferAnnualInvitation(page: Page) {
  await page.addLocatorHandler(page.locator("dialog.annual-screen[open]"), async (dialog) => {
    await expect(page).toHaveURL(liveOrigin + "/");
    await dialog.frameLocator("iframe").getByRole("button", { name: "稍后再看" }).click();
  }, { times: 1 });
}
