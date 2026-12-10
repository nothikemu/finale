import { expect, test } from "@playwright/test";
import { URLS } from "./constants";
import { mockLanyard, panel } from "./helpers";

/** Projects served from this site at /<slug> (src/config/hosted-projects.json), starting with articulate. */

test.describe("projects at /<slug>", () => {
  test("/articulate serves the app itself, with its own security policy", async ({ request }) => {
    const response = await request.get(`${URLS.healthy}/articulate`, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toMatch(/^text\/html/);
    expect(await response.text()).toContain("<title>articulate.");
    const csp = response.headers()["content-security-policy"] ?? "";
    // The app inlines its fonts as data: URLs, which the dashboard's own policy would block.
    expect(csp).toContain("font-src 'self' data:");
    expect(csp).toContain("frame-ancestors 'none'");
    // The rest of the dashboard's protections still apply.
    expect(response.headers()["x-frame-options"]).toBe("DENY");
    expect(response.headers()["x-content-type-options"]).toBe("nosniff");
  });

  test("/articulate/ ends up at the same page", async ({ request }) => {
    const response = await request.get(`${URLS.healthy}/articulate/`);
    expect(response.status()).toBe(200);
    expect(response.url()).toBe(`${URLS.healthy}/articulate`);
  });

  test("its link preview image is served next to it", async ({ request }) => {
    const response = await request.get(`${URLS.healthy}/articulate/og.png`);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toBe("image/png");
    expect((await response.body()).readUInt32BE(16)).toBe(1200);
  });

  test("the dashboard keeps its own, stricter policy", async ({ request }) => {
    const csp = (await request.get(`${URLS.healthy}/`)).headers()["content-security-policy"] ?? "";
    expect(csp).toContain("font-src 'self';");
    expect(csp).toContain("wss://api.lanyard.rest");
  });

  test("an unknown slug is still a 404", async ({ request }) => {
    expect((await request.get(`${URLS.healthy}/not-a-project`)).status()).toBe(404);
  });

  test("the app runs with no policy violations", async ({ page }) => {
    const refused: string[] = [];
    page.on("console", (message) => {
      if (/Content Security Policy|Refused to/i.test(message.text())) refused.push(message.text());
    });
    await page.goto("/articulate");
    await expect(page).toHaveTitle(/^articulate\./);
    await expect(page.locator("canvas").first()).toBeAttached();
    expect(refused).toEqual([]);
  });

  test("the projects panel links to it, above the GitHub list, even when GitHub is down", async ({ page }) => {
    await mockLanyard(page);
    for (const url of [URLS.healthy, URLS.outage]) {
      await page.goto(url);
      const live = panel(page, "projects").getByRole("list", { name: "live on this site" });
      const link = live.getByRole("link", { name: "articulate." });
      await expect(link).toHaveAttribute("href", "/articulate");
      await expect(live).toContainText("/articulate");
    }
  });
});
