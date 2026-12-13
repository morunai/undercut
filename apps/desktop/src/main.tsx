import "@xterm/xterm/css/xterm.css";
import "./theme/tokens.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { createDaemonClient } from "./daemon/create-client";
import { StoreContext } from "./state/context";
import { AppStore } from "./state/store";
import { MockTerminalTransport } from "./terminal/mock-transport";
import { TransportContext } from "./terminal/context";

const client = createDaemonClient(window.location.search);
const store = new AppStore(client);

// TODO(M0): swap for the PTY bridge transport (`tmux attach -t ccx:<thread>`).
const transport = new MockTerminalTransport((threadId) => {
  const { threads, statuslines } = store.getState().daemon;
  const t = threads.find((x) => x.id === threadId);
  if (!t) return undefined;
  return {
    title: t.title,
    cwd: t.worktreePath,
    model: statuslines.find((s) => s.threadId === threadId)?.model ?? "Opus",
  };
});

void store.start();

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");

createRoot(root).render(
  <StrictMode>
    <StoreContext.Provider value={store}>
      <TransportContext.Provider value={transport}>
        <App />
      </TransportContext.Provider>
    </StoreContext.Provider>
  </StrictMode>,
);
