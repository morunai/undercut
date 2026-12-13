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
  await expect(page.getByRole("status")).toContainText("Daemon down");
  await page.screenshot({ path: shot("daemon-down") });
});

test("thread states: exited thread with Resume, trust dialog, every status in the sidebar", async ({ page }) => {
  await ready(page, "static");
  const nav = page.getByRole("navigation");
  await nav.getByRole("button", { name: /docs pass/ }).click();
  await expect(page.getByText("Claude exited (code 0)")).toBeVisible();
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await page.waitForTimeout(200);
  await page.screenshot({ path: shot("exited-thread") });

  await nav.getByRole("button", { name: /onboarding flow/ }).click();
  await expect(page.getByRole("alert")).toContainText("Claude asks whether to trust this folder");
  await expect(page.locator(".xterm-rows").first()).toContainText("Do you trust the files in this folder?");
  await page.waitForTimeout(200);
  await page.screenshot({ path: shot("trust-dialog") });

  await page.getByRole("button", { name: "Trust folder" }).click();
  await expect(page.getByRole("alert")).toBeHidden();
});

test("unmanaged thread is read-only", async ({ page }) => {
  await ready(page, "static");
  await page
    .getByRole("navigation")
    .getByRole("button", { name: /session from a plain terminal/ })
    .click();
  await expect(page.getByText("Started outside ccx")).toBeVisible();
  await expect(page.getByText("outside ccx · read-only")).toBeVisible();
});

test("empty state", async ({ page }) => {
  await ready(page, "empty");
  await expect(page.getByText("No projects yet")).toBeVisible();
  await page.screenshot({ path: shot("empty-state") });
});

test("live simulation runs without page errors and keeps fork breadcrumbs readable", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`${m.text()} ${m.location().url}`);
  });
  await ready(page, "live");
  // Narrow fork tabs truncate the parent title, never the "msg #N" part.
  await expect(page.getByRole("tablist", { name: "Thread tabs" }).getByText(/^ · msg #14$/)).toBeVisible();
  // Three simulation ticks: statusline updates, a status change and a subagent spawn.
  await page.waitForTimeout(8_000);
  expect(errors).toEqual([]);
});
