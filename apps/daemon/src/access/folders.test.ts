/**
 * macOS privacy folders: which paths are protected, the gate's answers before/after a probe, probes limited to
 * registered folders, and a probe that blocks like a TCC prompt never stalling the event loop.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { CcxError } from "../errors";
import { tempDir } from "../testing";
import {
  FolderAccess,
  type FolderProbe,
  folderGate,
  lsProbe,
  type ProbeResult,
  protectedFolderOf,
  setFolderGate,
} from "./folders";

const HOME = "/Users/me";

/** A probe the test answers by hand (an unanswered prompt until then). */
function manualProbe() {
  const calls: string[] = [];
  const pending = new Map<string, (r: ProbeResult) => void>();
  const probe: FolderProbe = (folder) => {
    calls.push(folder);
    return { result: new Promise<ProbeResult>((resolve) => pending.set(folder, resolve)), cancel: () => {} };
  };
  const answer = (folder: string, r: ProbeResult) => {
    pending.get(folder)?.(r);
    pending.delete(folder);
  };
  return { probe, calls, answer };
}

afterEach(() => setFolderGate(undefined));

describe("protected folders", () => {
  test("Desktop, Documents, Downloads, iCloud Drive and other volumes; nothing else", () => {
    expect(protectedFolderOf("/Users/me/Desktop/Undercut", HOME)).toEqual({
      path: "/Users/me/Desktop",
      kind: "desktop",
    });
    expect(protectedFolderOf("/Users/me/Documents", HOME)?.kind).toBe("documents");
    expect(protectedFolderOf("/Users/me/Downloads/x/y", HOME)?.kind).toBe("downloads");
    expect(protectedFolderOf("/Users/me/Library/Mobile Documents/com~apple~CloudDocs/p", HOME)?.kind).toBe("icloud");
    expect(protectedFolderOf("/Volumes/Work/repo", HOME)).toEqual({ path: "/Volumes/Work", kind: "volume" });
    expect(protectedFolderOf("/Users/me/DesktopX/p", HOME)).toBeUndefined();
    expect(protectedFolderOf("/Users/me/code/p", HOME)).toBeUndefined();
    expect(protectedFolderOf("/Users/me/Desktop/../code", HOME)).toBeUndefined();
    expect(protectedFolderOf("relative/Desktop", HOME)).toBeUndefined();
  });
});

describe("FolderAccess", () => {
  test("QA stall: the account's privacy folders are protected even when $HOME points elsewhere", async () => {
    const m = manualProbe();
    const fa = new FolderAccess({
      home: "/private/tmp/scratch-home",
      accountHome: "/Users/real",
      enabled: true,
      registeredPaths: () => [],
      probe: m.probe,
      waitMs: 10,
    });
    // Another process's folder under the real ~/Desktop: never touched synchronously until its probe says ok.
    expect(fa.folderOf("/Users/real/Desktop/Undercut")).toEqual({ path: "/Users/real/Desktop", kind: "desktop" });
    expect(fa.mayTouch("/Users/real/Desktop/Undercut")).toBe(false);
    expect(fa.mayTouch("/Users/real/Library/Mobile Documents/x")).toBe(false);
    expect(fa.mayTouch("/private/tmp/scratch-home/Documents/y")).toBe(false);
    expect(fa.mayTouch("/private/tmp/scratch-home/code")).toBe(true);
    expect(fa.mayTouch("/Users/real/code")).toBe(true);
    const only = new FolderAccess({
      home: "/private/tmp/h",
      accountHome: false,
      enabled: true,
      registeredPaths: () => [],
    });
    expect(only.mayTouch("/Users/real/Desktop/Undercut")).toBe(true);
  });

  test("not macOS (disabled): every path may be touched, nothing is listed or probed", async () => {
    const m = manualProbe();
    const fa = new FolderAccess({
      home: HOME,
      enabled: false,
      registeredPaths: () => ["/Users/me/Desktop/p"],
      probe: m.probe,
    });
    expect(fa.mayTouch("/Users/me/Desktop/p")).toBe(true);
    await fa.require("/Users/me/Desktop/p");
    expect(await fa.refresh(10)).toEqual([]);
    expect(m.calls).toEqual([]);
  });

  test("a folder is off limits until its probe answers ok; only registered folders are probed", async () => {
    const m = manualProbe();
    const changes: string[] = [];
    const fa = new FolderAccess({
      home: HOME,
      enabled: true,
      registeredPaths: () => ["/Users/me/Desktop/a", "/Users/me/Desktop/b", "/Users/me/code/c"],
      probe: m.probe,
      waitMs: 20,
      onChange: (i) => changes.push(`${i.kind}:${i.status}`),
    });
    expect(fa.mayTouch("/Users/me/code/c")).toBe(true);
    expect(fa.mayTouch("/Users/me/Desktop/a")).toBe(false);
    // Not registered: never probed, never touched.
    expect(fa.mayTouch("/Users/me/Documents/x")).toBe(false);

    const list = await fa.start(20);
    expect(list).toEqual([{ path: "/Users/me/Desktop", kind: "desktop", status: "pending", projects: 2 }]);
    expect(m.calls).toEqual(["/Users/me/Desktop"]);

    // A user action meanwhile: waits briefly, then a 503 that says what to allow. No second probe.
    const err = await fa.require("/Users/me/Desktop/a").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CcxError);
    expect((err as CcxError).code).toBe("unavailable");
    expect((err as CcxError).message).toContain("Desktop folder");
    expect(m.calls).toEqual(["/Users/me/Desktop"]);

    m.answer("/Users/me/Desktop", "ok");
    await Bun.sleep(1);
    expect(fa.mayTouch("/Users/me/Desktop/a")).toBe(true);
    expect(fa.list()[0]?.status).toBe("ok");
    expect(changes).toEqual(["desktop:ok"]);
    await fa.require("/Users/me/Desktop/a");
    // ok folders are not probed again.
    await fa.refresh(10);
    expect(m.calls).toEqual(["/Users/me/Desktop"]);
    fa.stop();
  });

  test("denied: reported, re-probed later (the user may turn it on in System Settings)", async () => {
    const m = manualProbe();
    const fa = new FolderAccess({
      home: HOME,
      enabled: true,
      registeredPaths: () => ["/Users/me/Documents/p"],
      probe: m.probe,
      waitMs: 50,
    });
    const started = fa.refresh(1000);
    m.answer("/Users/me/Documents", "denied");
    expect((await started)[0]?.status).toBe("denied");
    const err = await fa.require("/Users/me/Documents/p").catch((e: unknown) => e);
    expect((err as CcxError).message).toContain("System Settings");
    const again = fa.refresh(1000);
    m.answer("/Users/me/Documents", "ok");
    expect((await again)[0]?.status).toBe("ok");
    expect(m.calls.length).toBe(2); // the re-probe started by require() was still in flight: reused
  });

  test("a probe blocked like a TCC prompt (a real child process) never stalls the event loop", async () => {
    let child: ReturnType<typeof Bun.spawn> | undefined;
    const blocking: FolderProbe = () => {
      child = Bun.spawn(["/bin/sleep", "30"], { stdio: ["ignore", "ignore", "ignore"] });
      const proc = child;
      return {
        result: proc.exited.then(() => "ok" as const),
        cancel: () => proc.kill("SIGKILL"),
      };
    };
    const fa = new FolderAccess({
      home: HOME,
      enabled: true,
      registeredPaths: () => ["/Users/me/Desktop/p"],
      probe: blocking,
      waitMs: 150,
    });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const t0 = Date.now();
    await fa.start(150);
    await fa.require("/Users/me/Desktop/p").catch(() => undefined);
    const elapsed = Date.now() - t0;
    clearInterval(timer);
    expect(elapsed).toBeLessThan(2000);
    expect(ticks).toBeGreaterThan(10); // timers kept firing while the probe was blocked
    expect(fa.list()[0]?.status).toBe("pending");
    fa.stop();
    await child?.exited; // stop() killed the probe we started
    expect(child?.signalCode).toBe("SIGKILL");
  });

  test("the process-wide gate: allow-all by default, the installed FolderAccess otherwise", async () => {
    expect(folderGate().mayTouch("/Users/me/Desktop/p")).toBe(true);
    const fa = new FolderAccess({ home: HOME, enabled: true, registeredPaths: () => [] });
    setFolderGate(fa);
    expect(folderGate().mayTouch("/Users/me/Desktop/p")).toBe(false);
    setFolderGate(undefined);
    expect(folderGate().mayTouch("/Users/me/Desktop/p")).toBe(true);
  });
});

describe("lsProbe", () => {
  test("a readable folder is ok; a missing one protects nothing (ok)", async () => {
    const dir = realpathSync(tempDir("probe-"));
    mkdirSync(join(dir, "Desktop"));
    expect(await lsProbe(join(dir, "Desktop")).result).toBe("ok");
    expect(await lsProbe(join(dir, "missing")).result).toBe("ok");
  });
});
