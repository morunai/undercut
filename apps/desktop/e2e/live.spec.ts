import type { Lane, StateSnapshot, Thread } from "@ccx/protocol";
import { expect, type Page, test } from "@playwright/test";
import * as sandbox from "./live-sandbox";

/**
 * GUI e2e with the REAL daemon and the REAL claude (haiku), driven only through the desktop UI (Vite dev in live
 * mode, i.e. the same webview code the Tauri app runs, talking to the daemon through the dev proxy). The daemon REST
 * API is read for assertions and evidence only. Isolation: e2e/live-sandbox.ts. Evidence: docs/acceptance/desktop.md.
 *
 *   CCX_LIVE_E2E=1 bunx playwright test -c e2e/live.config.ts
 */

test.skip(!process.env.CCX_LIVE_E2E, "real claude: run with CCX_LIVE_E2E=1 -c e2e/live.config.ts");

const shot = (name: string) => `screenshots/live-${name}.png`;
const TURN_MS = 180_000;

/** Records every `data-status` a sidebar thread row shows, with a timestamp (fast transitions are not missed). */
function recordStatuses(): void {
  const w = window as unknown as { __ccxStatus: Array<{ id: string; status: string; t: number }> };
  w.__ccxStatus = [];
  const seen = (el: Element) => {
    const id = el.getAttribute("data-thread-id");
    const status = el.getAttribute("data-status");
    if (!id || !status) return;
    const last = w.__ccxStatus.filter((x) => x.id === id).at(-1);
    if (last?.status !== status) w.__ccxStatus.push({ id, status, t: Date.now() });
  };
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === "attributes" && m.target instanceof Element) seen(m.target);
      for (const n of Array.from(m.addedNodes)) {
        if (!(n instanceof Element)) continue;
        if (n.hasAttribute("data-thread-id")) seen(n);
        for (const el of Array.from(n.querySelectorAll("[data-thread-id]"))) seen(el);
      }
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-status"] });
}

async function statuses(page: Page, id: string, since = 0): Promise<string[]> {
  const all = await page.evaluate(
    () => (window as unknown as { __ccxStatus: Array<{ id: string; status: string; t: number }> }).__ccxStatus,
  );
  return all.filter((x) => x.id === id && x.t >= since).map((x) => x.status);
}

const nav = (page: Page) => page.getByRole("navigation");
const row = (page: Page, id: string) => nav(page).locator(`[data-thread-id="${id}"]`);
const tabs = (page: Page) => page.getByRole("tablist", { name: "Thread tabs" });

async function activeTabId(page: Page): Promise<string> {
  return (await tabs(page).getByRole("tab", { selected: true }).getAttribute("data-tab-id")) ?? "";
}

async function terminalText(page: Page): Promise<string> {
  return (await page.locator('section[data-focused="true"] .xterm-rows').first().textContent()) ?? "";
}

async function thread(id: string): Promise<Thread> {
  const t = (await sandbox.api<StateSnapshot>("/v1/state")).threads.find((x) => x.id === id);
  if (!t) throw new Error(`thread ${id} missing`);
  return t;
}

/**
 * The human answers what claude puts on screen, through the UI: "Trust folder" for the folder-trust dialog (Q12),
 * Enter in the terminal (option 1, "Yes") for a permission prompt (the desktop has no permission card, patterns §11).
 */
async function answerDialogs(page: Page): Promise<string | undefined> {
  const trust = page.getByRole("button", { name: "Trust folder" });
  if (await trust.isVisible().catch(() => false)) {
    // The bar leaves as soon as the daemon reports the answer: a click that loses the race is fine.
    const ok = await trust.click({ timeout: 3_000 }).then(
      () => true,
      () => false,
    );
    await trust.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => undefined);
    return ok ? "trust" : undefined;
  }
  const notice = page.locator('section[data-focused="true"]').getByText(/^Permission for /);
  if (await notice.isVisible().catch(() => false)) {
    const what = (await notice.textContent().catch(() => null)) ?? "permission";
    await page.locator('section[data-focused="true"] [data-testid="terminal"]').click({ timeout: 3_000 });
    await page.keyboard.press("Enter");
    // One Enter per prompt: wait for the notice to go before looking again.
    await notice.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => undefined);
    return what;
  }
  return undefined;
}

/** Polls `done` while answering dialogs; returns what was answered. */
async function drive(page: Page, what: string, done: () => Promise<boolean>, ms = TURN_MS): Promise<string[]> {
  const answered: string[] = [];
  const deadline = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms: ${what} (answered: ${answered.join(", ")})`);
    const a = await answerDialogs(page);
    if (a) {
      answered.push(a);
      sandbox.log(`  answered in the UI: ${a}`);
    }
    await page.waitForTimeout(250);
  }
  return answered;
}

/** Claude is up in the thread's window: its session started and no dialog is pending. */
async function waitClaudeReady(page: Page, id: string): Promise<void> {
  await drive(page, `claude ready in ${id}`, async () => {
    const t = await thread(id);
    return Boolean(t.activeSessionId) && !t.pendingSessionId && !t.awaitingTrust && t.status === "idle";
  });
  await page.waitForTimeout(1500); // the TUI input box settles after SessionStart
}

async function typePrompt(page: Page, text: string): Promise<void> {
  await page.locator('section[data-focused="true"] [data-testid="terminal"]').click();
  await page.keyboard.type(text, { delay: 8 });
  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  await sandbox.start();
});

test.afterAll(async () => {
  for (const n of await sandbox.stop()) sandbox.log(n);
});

test("desktop UI against the real daemon and claude", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(recordStatuses);
  await page.goto("/?daemon=live");
  await expect(page.getByText("daemon · connected")).toBeVisible();
  await expect(page.locator("aside footer").getByText("live", { exact: true })).toBeVisible();

  let repoThread = "";
  let wsThread = "";
  let forkThread = "";

  await test.step("1. add a repo project and a workspace project", async () => {
    await expect(page.getByText("No projects yet")).toBeVisible();
    await page.getByRole("main").getByRole("button", { name: "Add project…" }).click();
    let dialog = page.getByRole("dialog", { name: "Add project" });
    await dialog.getByLabel("Folder path").fill(sandbox.REPO_DIR);
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(nav(page).getByText("notes", { exact: true })).toBeVisible();

    await nav(page).getByRole("button", { name: "Add project…" }).click();
    dialog = page.getByRole("dialog", { name: "Add project" });
    await dialog.getByLabel("Folder path").fill(sandbox.WORKSPACE_DIR);
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(nav(page).getByText("acme", { exact: true })).toBeVisible();
    await expect(nav(page).getByLabel("Workspace: a folder of repositories")).toHaveCount(1);

    const s = await sandbox.api<StateSnapshot>("/v1/state");
    sandbox.log(`projects: ${s.projects.map((p) => `${p.name}=${p.kind} ${p.repoPath}`).join(", ")}`);
    expect(s.projects.map((p) => [p.name, p.kind])).toEqual([
      ["notes", "repo"],
      ["acme", "workspace"],
    ]);
  });

  await test.step("2. new thread from the UI, prompt typed into the terminal, working → idle in the sidebar", async () => {
    await nav(page).getByRole("button", { name: "New thread in notes" }).click();
    await expect.poll(() => activeTabId(page), { timeout: 30_000 }).toMatch(/^thr_/);
    repoThread = await activeTabId(page);
    sandbox.log(`repo thread ${repoThread}`);
    await waitClaudeReady(page, repoThread);
    const since = Date.now();
    await typePrompt(page, "Reply with just the word PONG and nothing else. Do not use any tools.");
    await drive(page, "PONG turn", async () => {
      const seq = await statuses(page, repoThread, since);
      return seq.includes("working") && seq.at(-1) === "idle";
    });
    const seq = await statuses(page, repoThread, since);
    sandbox.log(`sidebar statuses of ${repoThread} after the prompt: ${seq.join(" → ")}`);
    expect(seq.indexOf("working")).toBeLessThan(seq.lastIndexOf("idle"));
    await expect.poll(() => terminalText(page), { timeout: 10_000 }).toContain("PONG");
    await page.screenshot({ path: shot("1-thread-idle") });
  });

  await test.step("3. Claude renames the thread with rename_thread; the tab title follows", async () => {
    await typePrompt(
      page,
      "Call the rename_thread tool from the ccx MCP server to set this thread's title to exactly: pelican notes. Then reply OK.",
    );
    const answered = await drive(page, "tab renamed", async () =>
      ((await tabs(page).getByRole("tab", { selected: true }).textContent()) ?? "").includes("pelican notes"),
    );
    sandbox.log(`rename: answered ${answered.length ? answered.join(", ") : "nothing"}`);
    await expect(row(page, repoThread)).toContainText("pelican notes");
    expect((await thread(repoThread)).title).toBe("pelican notes");
    await drive(page, "rename turn idle", async () => (await thread(repoThread)).status === "idle");
    await page.screenshot({ path: shot("2-renamed") });
  });

  await test.step("4. workspace thread: runs at the root, the worktree it makes shows up as a lane, lane shell", async () => {
    await nav(page).getByRole("button", { name: "New thread in acme" }).click();
    await expect.poll(() => activeTabId(page), { timeout: 30_000 }).not.toBe(repoThread);
    wsThread = await activeTabId(page);
    sandbox.log(`workspace thread ${wsThread}`);
    const t = await thread(wsThread);
    expect(t.worktreePath).toBeUndefined();
    expect(t.branch).toBeUndefined();
    expect(t.cwd).toContain("/acme");
    await waitClaudeReady(page, wsThread);
    await expect(page.getByTestId("thread-cwd")).toContainText("acme");
    await expect(page.getByTestId("thread-branch")).toHaveCount(0);

    await typePrompt(
      page,
      "Run exactly this one shell command with the Bash tool and nothing else, then reply DONE: git -C api worktree add .worktrees/demo -b demo",
    );
    const laneButton = nav(page).getByRole("button", { name: "Open shell in api @ demo" });
    await drive(page, "lane appears in the sidebar", () => laneButton.isVisible());
    const lanes = (await sandbox.api<{ lanes: Lane[] }>("/v1/lanes")).lanes;
    sandbox.log(`lanes: ${JSON.stringify(lanes.map((l) => ({ id: l.id, branch: l.branch, threadId: l.threadId })))}`);
    const lane = lanes.find((l) => l.branch === "demo");
    expect(lane?.threadId).toBe(wsThread);
    // Nested under the thread that made it.
    await expect(nav(page).locator(`[data-thread-id="${wsThread}"] + ul`)).toContainText("api @ demo");
    await drive(page, "worktree turn idle", async () => (await thread(wsThread)).status === "idle");

    await laneButton.click();
    await expect.poll(() => activeTabId(page), { timeout: 15_000 }).toBe(lane?.id);
    await expect(page.getByRole("region", { name: "Lane shell api @ demo" })).toBeVisible();
    await page.waitForTimeout(1500);
    await typePrompt(page, "git branch --show-current");
    await expect.poll(() => terminalText(page), { timeout: 15_000 }).toMatch(/\bdemo\b[\s\S]*\bdemo\b/);
    await page.screenshot({ path: shot("3-workspace-lane-shell") });
  });

  await test.step("5. fork from the UI opens a nested tab", async () => {
    await row(page, repoThread).click();
    await expect.poll(() => activeTabId(page)).toBe(repoThread);
    await page.getByRole("button", { name: "Fork thread" }).click();
    await expect.poll(() => activeTabId(page), { timeout: 30_000 }).not.toBe(repoThread);
    forkThread = await activeTabId(page);
    sandbox.log(`fork ${forkThread}`);
    await expect(tabs(page).getByRole("tab", { selected: true })).toContainText("branched from pelican notes");
    // Nested under its parent in the sidebar (fork rows carry the ↳ marker).
    await expect(row(page, forkThread)).toContainText("↳");
    expect((await thread(forkThread)).parentThreadId).toBe(repoThread);
    await waitClaudeReady(page, forkThread);
    await page.screenshot({ path: shot("4-fork-tab") });
  });

  await test.step("6. tmux server killed + daemon crash + restart: threads come back dormant, resume on click", async () => {
    const before = await sandbox.api<StateSnapshot>("/v1/state");
    const managed = before.threads.filter((t) => !t.unmanaged).map((t) => t.id);
    const sessions = new Map(before.threads.map((t) => [t.id, t.activeSessionId]));
    sandbox.log(`before crash: ${managed.length} threads, ${sandbox.claudeProcs().length} claude processes`);

    const killedAt = Date.now();
    sandbox.tmux("kill-server");
    await expect.poll(() => sandbox.claudeProcs().length, { timeout: 15_000 }).toBe(0);
    sandbox.log(`all claude processes exited ${Date.now() - killedAt} ms after tmux kill-server`);
    await sandbox.killDaemon();
    await expect(page.getByRole("status").filter({ hasText: /Reconnecting|Daemon down/ })).toBeVisible({
      timeout: 30_000,
    });
    await page.screenshot({ path: shot("5-daemon-down") });

    const restartedAt = Date.now();
    const d = await sandbox.startDaemon();
    const after = await sandbox.api<StateSnapshot>("/v1/state");
    const statusAfter = after.threads.filter((t) => managed.includes(t.id)).map((t) => `${t.id}=${t.status}`);
    sandbox.log(`restarted daemon pid ${d.pid} in ${d.readyMs} ms; statuses: ${statusAfter.join(" ")}`);
    for (const id of managed) expect(after.threads.find((t) => t.id === id)?.status).toBe("dormant");
    sandbox.log(
      `claude processes right after restart (lazy windows, nothing launched): ${sandbox.claudeProcs().length}`,
    );

    await expect(page.getByText("daemon · connected")).toBeVisible({ timeout: 60_000 });
    // The sidebar showed every thread dormant (the pane on screen re-attaches by itself, which releases its thread).
    for (const id of managed) {
      await expect.poll(async () => (await statuses(page, id, restartedAt)).includes("dormant")).toBe(true);
    }
    await page.screenshot({ path: shot("6-dormant-after-restart") });

    // Click the repo thread: the tab opens, the PTY releases the lazy window, claude --resume runs.
    const visible = await activeTabId(page);
    expect(visible).not.toBe(repoThread);
    expect((await thread(repoThread)).status).toBe("dormant");
    await row(page, repoThread).click();
    await drive(page, "repo thread resumed", async () => {
      const t = await thread(repoThread);
      return t.status === "idle" && t.activeSessionId === sessions.get(repoThread);
    });
    const seq = await statuses(page, repoThread, restartedAt);
    sandbox.log(`sidebar statuses of ${repoThread} after restart: ${seq.join(" → ")}`);
    expect(seq[0]).toBe("dormant");
    expect(seq.at(-1)).toBe("idle");
    await expect.poll(() => terminalText(page), { timeout: 30_000 }).toContain("PONG");
    await page.screenshot({ path: shot("7-resumed") });
  });

  expect(errors).toEqual([]);
});
