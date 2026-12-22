/** `ccx daemon`: run the daemon in the foreground until SIGINT/SIGTERM (launchd runs exactly this). */
import { takeHelper } from "../access/helper";
import { startDaemon } from "../daemon";
import type { DaemonRunOptions } from "./context";
import { EXIT } from "./errors";

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runDaemon({ env, io, signal }: DaemonRunOptions): Promise<number> {
  const log = (message: string, err?: unknown) =>
    io.err(err === undefined ? `ccx daemon: ${message}` : `ccx daemon: ${message}: ${describeError(err)}`);
  const helper = takeHelper(env, () => process.kill(process.pid, "SIGTERM"));
  const daemon = await startDaemon({ env, log, ...(helper ? { helper } : {}) });
  // The token value is never printed; only where it lives.
  io.out(`ccx daemon ${daemon.server.urls.join(" ")} (token file ${daemon.config.tokenPath})`);
  const r = daemon.recovery;
  io.out(
    `recovery: ${r.windowsRecreated.length} window(s) recreated dormant, ${r.resumed.length} pinned resumed, ` +
      `${r.agentsInterrupted} agent(s) interrupted, ${r.orphanWindows.length} orphan window(s)`,
  );
  // `ccx token rotate` writes a new token file and sends SIGHUP (ADR 0002 C24).
  const onHup = () => {
    try {
      daemon.reloadToken();
    } catch (err) {
      log("token reload failed; still serving with the previous token", err);
    }
  };
  process.on("SIGHUP", onHup);
  await new Promise<void>((resolve) => {
    if (!signal) return; // no signal: run until the process is killed
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  process.off("SIGHUP", onHup);
  await daemon.stop();
  io.out("ccx daemon stopped (tmux windows and claude keep running)");
  return EXIT.ok;
}
