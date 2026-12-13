import "@xterm/xterm/css/xterm.css";
import "./theme/app.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { createConnection } from "./daemon/create-client";
import { StoreContext } from "./state/context";
import { AppStore } from "./state/store";
import { TransportContext } from "./terminal/context";

// Mock daemon by default; `VITE_CCX_DAEMON=live` (or `?daemon=live`) uses the real one through the dev proxy.
const { client, transport: makeTransport } = createConnection(window.location.search);
const store = new AppStore(client);
const transport = makeTransport(client);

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
