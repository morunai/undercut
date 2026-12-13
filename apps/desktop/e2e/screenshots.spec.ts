import { expect, type Page, test } from "@playwright/test";

/**
 * Screenshots of the web build against the mock daemon (SPEC §10: UI PRs attach screenshots).
 * `scenario=static` disables the timed simulation so shots are stable.
 * Output: apps/desktop/screenshots/*.png
 */

const shot = (name: string) => `screenshots/${name}.png`;

async function ready(page: Page, scenario: string) {
  await page.goto(`/?scenario=${scenario}`);
  await expect(page.getByRole("navigation")).toBeVisible();
  if (scenario !== "empty") {
    await expect(page.locator(".xterm-rows").first()).toContainText("Welcome to Claude Code!");
  }
  // Let fonts and the xterm fit settle.
  await page.waitForTimeout(300);
}

test("default layout", async ({ page }) => {
  await ready(page, "static");
  const tabs = page.getByRole("tablist", { name: "Thread tabs" });
  await expect(tabs.getByRole("tab", { selected: true })).toContainText("feat-auth");
  await expect(tabs).toContainText("branched from feat-auth · msg #14");
  await expect(page.getByLabel("Statusline")).toBeVisible();
  await expect(page.getByLabel("Background tasks")).toContainText("Running");
  await page.screenshot({ path: shot("default-layout") });
});

test("subagent transcript panel beside the terminal", async ({ page }) => {
  await ready(page, "static");
  await page.getByRole("tablist", { name: "Agents" }).getByRole("tab", { name: /e2e/ }).click();
  const panel = page.getByRole("region", { name: /Subagent transcript: e2e/ });
  await expect(panel).toContainText("Run the auth e2e suite");
  // Failed tool results start expanded.
  await expect(panel).toContainText("expected 200, received 401");
  // The terminal stays visible next to the panel.
  await expect(page.getByTestId("terminal")).toBeVisible();
  await page.screenshot({ path: shot("subagent-panel") });
});

test("command palette", async ({ page }) => {
  await ready(page, "static");
  await page.keyboard.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("combobox").fill("re");
  await expect(dialog.getByRole("option", { name: /redis cluster mode/ })).toBeVisible();
  await page.screenshot({ path: shot("command-palette") });
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
});

test("split view", async ({ page }) => {
  await ready(page, "static");
  await page.getByRole("button", { name: "Toggle split view" }).click();
  await expect(page.getByTestId("terminal")).toHaveCount(2);
  await expect(page.locator(".xterm-rows").nth(1)).toContainText("Welcome to Claude Code!");
  await page.waitForTimeout(200);
  await page.screenshot({ path: shot("split-view") });
});

test("daemon down", async ({ page }) => {
  await ready(page, "down");
  await expect(page.getByRole("status")).toContainText("Daemon unreachable");
  await page.screenshot({ path: shot("daemon-down") });
});

test("empty state", async ({ page }) => {
  await ready(page, "empty");
  await expect(page.getByText("No projects yet")).toBeVisible();
  await page.screenshot({ path: shot("empty-state") });
});
