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
  await expect(page.getByRole("button", { name: "Add project…" }).first()).toBeVisible();
  await page.screenshot({ path: shot("empty-state") });
});

test("add project: path dialog in the browser (the app uses the native folder picker)", async ({ page }) => {
  await ready(page, "empty");
  await page.getByRole("main").getByRole("button", { name: "Add project…" }).click();
  const dialog = page.getByRole("dialog", { name: "Add project" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  await dialog.getByLabel("Folder path").fill("code/relative");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("absolute path");
  await dialog.getByLabel("Folder path").fill("/Users/me/code/acme");
  await page.screenshot({ path: shot("add-project") });
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const nav = page.getByRole("navigation");
  await expect(nav.getByText("acme", { exact: true })).toBeVisible();
  await expect(nav.getByLabel("Workspace: a folder of repositories")).toBeVisible();
});

test("workspace project: lanes under their thread, conflict warning, cwd instead of branch", async ({ page }) => {
  await ready(page, "static");
  const nav = page.getByRole("navigation");
  // Collapse the repo projects so the workspace fits in the shot.
  await nav.getByRole("button", { name: /^storefront/ }).click();
  await nav.getByRole("button", { name: /^undercut/ }).click();
  await nav.locator('[data-thread-id="thr_login_flow"]').click();

  const lanes = nav.getByRole("list", { name: "Lanes of login flow" });
  await expect(lanes.getByRole("button", { name: "Open shell in api @ feat/login" })).toBeVisible();
  await expect(lanes.getByRole("button", { name: "Open shell in web @ feat/login" })).toBeVisible();
  await expect(lanes.getByLabel("Pull request for web @ feat/login")).toBeVisible();
  await expect(nav.getByRole("list", { name: "Unattributed lanes of acme" })).toContainText("web @");
  await expect(nav.getByTestId("lane-conflict")).toContainText("Same worktree used by 2 live threads");

  // Workspace threads have no branch: the header shows the folder claude runs in.
  await expect(page.getByTestId("thread-cwd")).toContainText("…/code/acme");
  await expect(page.getByTestId("thread-branch")).toHaveCount(0);
  // GLM-style statusline: model + context only, no 5h / 7d / cost, never NaN.
  const sl = page.getByLabel("Statusline");
  await expect(sl).toContainText("glm-4.6");
  await expect(sl).toContainText("ctx");
  await expect(sl).not.toContainText("5h");
  await expect(sl).not.toContainText("$");
  await expect(page.locator("body")).not.toContainText("NaN");
  await page.waitForTimeout(200);
  await page.screenshot({ path: shot("workspace-lanes") });

  // A backend that reports only a model: no meters at all.
  await nav.locator('[data-thread-id="thr_billing"]').click();
  await expect(page.getByLabel("Statusline")).toContainText("example-backend-model");
  await expect(page.getByLabel("Statusline")).not.toContainText("ctx");
  await expect(page.locator("body")).not.toContainText("NaN");
});

test("lane shell opens in a tab, and Alt-click opens one in the split pane", async ({ page }) => {
  await ready(page, "static");
  const nav = page.getByRole("navigation");
  await nav.getByRole("button", { name: /^storefront/ }).click();
  await nav.getByRole("button", { name: "Open shell in api @ fix/billing-rounding" }).click();
  const tabs = page.getByRole("tablist", { name: "Thread tabs" });
  await expect(tabs.getByRole("tab", { selected: true })).toContainText("api @ fix/billing-rounding");
  const pane = page.getByRole("region", { name: "Lane shell api @ fix/billing-rounding" });
  await expect(pane).toContainText("2 live threads use this worktree");
  await expect(pane).toContainText("billing cleanup");
  await expect(page.locator(".xterm-rows").first()).toContainText("fix/billing-rounding");

  await nav.getByRole("button", { name: "Open shell in api @ feat/login" }).click({ modifiers: ["Alt"] });
  await expect(page.getByTestId("terminal")).toHaveCount(2);
  await expect(page.locator(".xterm-rows").nth(1)).toContainText("feat/login");
  await page.waitForTimeout(200);
  await page.screenshot({ path: shot("lane-shell") });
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
  // The fork button in the header opens the fork in a new tab.
  const before = await page.getByRole("tablist", { name: "Thread tabs" }).getByRole("tab").count();
  await page.getByRole("button", { name: "Fork thread" }).click();
  await expect(page.getByRole("tablist", { name: "Thread tabs" }).getByRole("tab")).toHaveCount(before + 1);
  await expect(page.getByRole("tablist", { name: "Thread tabs" }).getByRole("tab", { selected: true })).toContainText(
    "branched from feat-auth",
  );
  // Three simulation ticks: statusline updates, a status change and a subagent spawn.
  await page.waitForTimeout(8_000);
  expect(errors).toEqual([]);
});
