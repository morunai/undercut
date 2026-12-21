/** What the kernel says must be what `ps` and `lsof` say: the callers' rules were written against those. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { lsofListenProbe, psProcessTree, systemListenProbe, systemProcessTree } from "../terminals/ports";
import { tempDir } from "../testing";
import { psProcessLister, systemProcessLister } from "../threads/elsewhere";
import { psPaneInspector, systemPaneInspector } from "../threads/foreground";
import { killTestServer, privateSocket, tmuxRaw, waitUntil } from "../tmux/testkit";
import { processReader } from "./processes";

const native = process.platform === "darwin" ? describe : describe.skip;

native("processReader", () => {
  const socket = privateSocket("procs");
  // bun test keeps UTC to itself; `ps` prints start times in the zone of its environment.
  const zone = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "Asia/Kolkata";
  });
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    killTestServer(socket);
  });
  const reader = () => {
    const r = processReader();
    if (!r) throw new Error("no native process reader on this Mac");
    return r;
  };

  test("describes this process and its children", async () => {
    const child = Bun.spawn(["/bin/sleep", "30"], { cwd: tempDir("cwd") });
    try {
      const me = reader().table().get(process.pid);
      expect(me?.ppid).toBe(process.ppid);
      expect(reader().table().list().length).toBeGreaterThan(20);
      expect(reader().table().children(process.pid)).toContain(child.pid);
      expect(reader().table().get(child.pid)).toMatchObject({ ppid: process.pid, comm: "sleep" });
      const table = reader().table();
      expect(reader().table(60_000)).toBe(table);
      expect(reader().table()).not.toBe(table);
      expect(reader().args(child.pid)).toBe("/bin/sleep 30");
      expect(reader().cwd(process.pid)).toBe(realpathSync(process.cwd()));
    } finally {
      child.kill();
      await child.exited;
    }
    expect(reader().table().get(child.pid)).toBeUndefined();
    expect(reader().args(child.pid)).toBeUndefined();
    expect(reader().listeningPorts(child.pid)).toEqual([]);
  });

  test("a listing has the pids, names, terminals, command lines and start times of ps", async () => {
    // A newline in an argument (a prompt) stays inside its entry; a line longer than the first buffer is whole.
    const long = "x".repeat(100_000);
    const child = Bun.spawn(["/bin/bash", "-c", "sleep 30; :", `two\nlines\tand ${long}`]);
    try {
      const pids = [child.pid];
      const [mine, theirs] = await Promise.all([systemProcessLister.listPids?.(pids), psProcessLister.listPids(pids)]);
      const byPid = (list: typeof theirs = []) => [...list].sort((a, b) => a.pid - b.pid);
      expect(byPid(mine)).toEqual(byPid(theirs));
      expect(byPid(mine).find((p) => p.pid === child.pid)?.args).toContain("two\\012lines\\011and");
      const all = await systemProcessLister.list();
      expect(all).toContainEqual(byPid(theirs)[0] as (typeof all)[0]);
      // Processes of other users too (launchd is root's).
      expect(all.find((p) => p.pid === 1)?.comm).toBe("launchd");
    } finally {
      child.kill();
    }
  });

  test("a pane looks the same: leader, foreground group, everything on the terminal", async () => {
    const command = "sleep 31 & exec sleep 32";
    tmuxRaw(socket, "new-session", "-d", "-s", "p", "/bin/sh", "-c", command);
    const pid = Number(tmuxRaw(socket, "display-message", "-p", "#{pane_pid}"));
    await waitUntil(async () => (await psPaneInspector(pid))?.processes.every((p) => p.comm === "sleep"));
    const [mine, theirs] = await Promise.all([systemPaneInspector(pid), psPaneInspector(pid)]);
    expect(mine).toEqual(theirs as NonNullable<typeof theirs>);
    expect(mine?.processes.map((p) => p.args).sort()).toEqual(["sleep 31", "sleep 32"]);
    // No terminal: nothing to say about it, as with ps.
    expect(await systemPaneInspector(process.pid)).toEqual((await psPaneInspector(process.pid)) as undefined);
  });

  test("a foreground job of another user is named as ps names it", async () => {
    // `top` is setuid root: its command line cannot be read, but a tab titled "(top)" would be wrong.
    tmuxRaw(socket, "new-session", "-d", "-s", "top", "/usr/bin/top");
    const pid = Number(tmuxRaw(socket, "display-message", "-p", "-t", "=top:", "#{pane_pid}"));
    await waitUntil(async () => (await psPaneInspector(pid))?.leader.comm === "top");
    expect((await systemPaneInspector(pid))?.processes[0]?.args).toBe("/usr/bin/top");
  });

  test("the process tree and the listening ports are those of ps and lsof", async () => {
    const v4 = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const v6 = Bun.serve({ hostname: "::1", port: 0, fetch: () => new Response("") });
    try {
      const [ports, expected] = await Promise.all([systemListenProbe([process.pid]), lsofListenProbe([process.pid])]);
      const sorted = (m: Map<number, number[]>) => [...(m.get(process.pid) ?? [])].sort((a, b) => a - b);
      expect(sorted(ports)).toEqual(sorted(expected));
      expect(sorted(ports)).toEqual(expect.arrayContaining([v4.port as number, v6.port as number]));
      const [tree, ps] = await Promise.all([systemProcessTree(), psProcessTree()]);
      expect(tree?.children.get(process.ppid)).toContain(process.pid);
      expect(tree?.commands.get(process.pid)).toEqual(ps?.commands.get(process.pid));
      expect(tree?.commands.get(2 ** 30)).toBeUndefined();
    } finally {
      v4.stop(true);
      v6.stop(true);
    }
  });
});
