/** Readable titles (QA P2): placeholders, first prompts, terminal jobs; never over a user's title. */
import { describe, expect, test } from "bun:test";
import { ManualClock } from "../clock";
import { InMemoryEventBus } from "../events";
import { createIdProvider } from "../ids";
import { createStore } from "../store";
import { makeProject, makeThread } from "../store/fixtures";
import type { PaneSnapshot } from "./foreground";
import { DaemonThreadService } from "./service";
import { isPlaceholderTitle, jobTitle, promptTitle, TitleMonitor, uniqueTitle } from "./titles";

const leader = (comm: string, pgid: number, tpgid: number) => ({ pid: 10, pgid, tpgid, comm });

describe("title text", () => {
  test("first prompt → one short line", () => {
    expect(promptTitle("Fix the cart total when a coupon is applied\n\nDetails…")).toBe(
      "Fix the cart total when a coupon is applied",
    );
    expect(promptTitle("\n\n## Add `login` with **GitHub**:")).toBe("Add login with GitHub");
    expect(promptTitle("- refactor the payment module so that every provider shares one retry policy please")).toBe(
      "refactor the payment module so that every…",
    );
    expect(promptTitle("/clear")).toBeUndefined();
    expect(promptTitle("   \n ")).toBeUndefined();
  });

  test("placeholders, numbered forms included", () => {
    for (const t of ["New thread", "terminal", "Terminal 3", "Terminal session 12", "New Claude thread", undefined]) {
      expect(isPlaceholderTitle(t)).toBe(true);
    }
    for (const t of ["Fix cart", "Terminal stuff", "npm run dev"]) expect(isPlaceholderTitle(t)).toBe(false);
  });

  test("unique within a project", () => {
    expect(uniqueTitle("Terminal", new Set())).toBe("Terminal");
    expect(uniqueTitle("Terminal", new Set(["Terminal", "Terminal 2"]))).toBe("Terminal 3");
  });

  test("terminal job titles: shell and folder at the prompt, the job otherwise, claude flagged", () => {
    const idle: PaneSnapshot = {
      leader: leader("-zsh", 10, 10),
      processes: [{ pid: 10, pgid: 10, comm: "zsh", args: "-zsh" }],
    };
    expect(jobTitle(idle, "/Users/me/src/undercut", "/Users/me")).toEqual({ title: "zsh — undercut", claude: false });
    expect(jobTitle(idle, "/Users/me", "/Users/me")?.title).toBe("zsh — ~");
    const npm: PaneSnapshot = {
      leader: leader("zsh", 10, 20),
      processes: [
        { pid: 10, pgid: 10, comm: "zsh", args: "-zsh" },
        { pid: 20, pgid: 20, comm: "node", args: "node /opt/homebrew/bin/npm run dev" },
        { pid: 21, pgid: 20, comm: "node", args: "node vite" },
      ],
    };
    expect(jobTitle(npm, "/x/app")).toEqual({ title: "npm run dev", claude: false });
    const vim: PaneSnapshot = {
      leader: leader("zsh", 10, 30),
      processes: [{ pid: 30, pgid: 30, comm: "vim", args: "/usr/bin/vim notes.md" }],
    };
    expect(jobTitle(vim, "/x/app")?.title).toBe("vim notes.md");
    const claude: PaneSnapshot = {
      leader: leader("zsh", 10, 40),
      processes: [{ pid: 40, pgid: 40, comm: "2.1.346", args: "claude" }],
    };
    expect(jobTitle(claude, "/x/app")).toEqual({ title: "claude — app", claude: true });
  });
});

describe("ThreadService titles", () => {
  function setup() {
    const clock = new ManualClock();
    const store = createStore({ path: ":memory:", clock });
    const bus = new InMemoryEventBus({ clock });
    store.insertProject(makeProject());
    const svc = new DaemonThreadService({
      store,
      tmux: {} as never,
      worktrees: {} as never,
      bus,
      ids: createIdProvider(),
      clock,
      launch: { claudeBin: "claude", daemonUrl: "http://127.0.0.1:1", home: "/tmp" },
    });
    return { store, svc };
  }

  test("the first prompt titles a placeholder once; a user's title is never replaced", () => {
    const { store, svc } = setup();
    store.insertThread(makeThread({ id: "thr_a", title: "New thread", titleSource: "default" }));
    store.insertThread(makeThread({ id: "thr_u", title: "Mine", titleSource: "user" }));
    svc.promptSubmitted("thr_a", "Fix the flaky login test");
    svc.promptSubmitted("thr_a", "and also the signup one");
    svc.promptSubmitted("thr_u", "Fix the flaky login test");
    expect(store.getThread("thr_a")).toMatchObject({ title: "Fix the flaky login test", titleSource: "prompt" });
    expect(store.getThread("thr_u")).toMatchObject({ title: "Mine", titleSource: "user" });
    // Renaming makes it the user's.
    svc.updateThread("thr_a", { title: "Login flake" });
    svc.autoTitle("thr_a", "something else", "prompt");
    expect(store.getThread("thr_a")).toMatchObject({ title: "Login flake", titleSource: "user" });
  });

  test("terminal tabs: job titles stay current and unique; a claude's first prompt wins over the job", () => {
    const { store, svc } = setup();
    store.insertThread(makeThread({ id: "thr_t1", kind: "terminal", title: "Terminal", titleSource: "default" }));
    store.insertThread(makeThread({ id: "thr_t2", kind: "terminal", title: "Terminal 2", titleSource: "default" }));
    svc.autoTitle("thr_t1", "zsh — app", "job");
    svc.autoTitle("thr_t2", "zsh — app", "job");
    expect(store.getThread("thr_t1")?.title).toBe("zsh — app");
    expect(store.getThread("thr_t2")?.title).toBe("zsh — app 2");
    svc.autoTitle("thr_t2", "npm run dev", "job");
    expect(store.getThread("thr_t2")).toMatchObject({ title: "npm run dev", titleSource: "job" });
    svc.promptSubmitted("thr_t1", "Explain the build");
    expect(store.getThread("thr_t1")).toMatchObject({ title: "Explain the build", titleSource: "prompt" });
  });

  test("the monitor titles terminal tabs from their pane; never a user's or a claude tab", async () => {
    const { store, svc } = setup();
    store.insertThread(makeThread({ id: "thr_t", kind: "terminal", title: "Terminal", titleSource: "default" }));
    store.insertThread(makeThread({ id: "thr_u", kind: "terminal", title: "Logs", titleSource: "user" }));
    store.insertThread(makeThread({ id: "thr_c", title: "New thread", titleSource: "default" }));
    const snap: PaneSnapshot = {
      leader: leader("zsh", 10, 10),
      processes: [{ pid: 10, pgid: 10, comm: "zsh", args: "-zsh" }],
    };
    const inspected: number[] = [];
    const monitor = new TitleMonitor({
      store,
      tmux: {
        listWindows: async () => [
          { name: "thr_t", paneId: "%1", panePid: 11, paneDead: false },
          { name: "thr_u", paneId: "%2", panePid: 12, paneDead: false },
          { name: "thr_c", paneId: "%3", panePid: 13, paneDead: false },
        ],
        panePaths: async () => new Map([["%1", "/Users/me/src/shop"]]),
      },
      paneInspector: async (pid) => {
        inspected.push(pid);
        return snap;
      },
      autoTitle: (id, title, source) => svc.autoTitle(id, title, source),
      intervalMs: 0,
    });
    await monitor.check();
    expect(inspected).toEqual([11]);
    expect(store.getThread("thr_t")).toMatchObject({ title: "zsh — shop", titleSource: "job" });
    expect(store.getThread("thr_u")?.title).toBe("Logs");
  });

  test("the monitor changes nothing while titles are right, and numbers move up in the pass that frees one", async () => {
    const { store, svc } = setup();
    for (const id of ["thr_1", "thr_2", "thr_3"]) {
      store.insertThread(makeThread({ id, kind: "terminal", title: "Terminal", titleSource: "default" }));
    }
    const job = new Map([1, 2, 3].map((pid) => [pid, "zsh"]));
    let applied = 0;
    const monitor = new TitleMonitor({
      store,
      tmux: {
        listWindows: async () =>
          [1, 2, 3].map((n) => ({ name: `thr_${n}`, paneId: `%${n}`, panePid: n, paneDead: false })),
        panePaths: async () => new Map([1, 2, 3].map((n) => [`%${n}`, "/src/shop"])),
      },
      paneInspector: async (pid) => ({
        leader: leader("zsh", pid, job.get(pid) === "zsh" ? pid : 40),
        processes: [{ pid: 40, pgid: 40, comm: "make", args: job.get(pid) as string }],
      }),
      autoTitle: (id, title, source) => {
        applied++;
        svc.autoTitle(id, title, source);
      },
      intervalMs: 0,
    });
    const titles = () => store.listThreads().map((t) => t.title);
    await monitor.check();
    expect(titles()).toEqual(["zsh — shop", "zsh — shop 2", "zsh — shop 3"]);
    applied = 0;
    await monitor.check();
    expect(applied).toBe(0);
    job.set(1, "make all");
    await monitor.check();
    expect(titles()).toEqual(["make all", "zsh — shop", "zsh — shop 2"]);
  });
});

test("bug 23: the text of a handoff names no thread", () => {
  expect(promptTitle("[Undercut handoff from Claude Code]\n\nThe user worked on this")).toBeUndefined();
});
