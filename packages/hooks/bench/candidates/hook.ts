// Benchmark-only candidate: the same transport as bin/ccx-hook, written as a
// Bun script. Used to compare cold-start latency (README "Latency"); not shipped.
const event = process.argv[2] ?? "";
try {
  const body = await Bun.stdin.arrayBuffer();
  if (/^[A-Za-z]+$/.test(event) && event !== "PermissionRequest") {
    const home = process.env.CCX_HOME || `${process.env.HOME}/.ccx`;
    const token = (await Bun.file(`${home}/token`).text()).trim();
    if (token) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      };
      const tid = process.env.CCX_THREAD_ID;
      if (tid) headers["x-ccx-thread-id"] = tid;
      const base = (process.env.CCX_DAEMON_URL || "http://127.0.0.1:47800").replace(/\/$/, "");
      await fetch(`${base}/v1/hooks/${event}`, {
        method: "POST",
        body,
        headers,
        signal: AbortSignal.timeout(500),
      });
    }
  }
} catch {}
process.exit(0);

export {};
