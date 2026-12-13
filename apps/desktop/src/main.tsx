import "@xterm/xterm/css/xterm.css";
import "./theme/app.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { createConnection } from "./daemon/create-client";
import { canPickFolder, pickFolder } from "./daemon/tauri-dialog";
import { StoreContext } from "./state/context";
import { AppStore } from "./state/store";
import { TransportContext } from "./terminal/context";

// Browser: mock daemon by default, `?daemon=live` uses the real one through the dev proxy. Tauri app: live by default.
const { client, transport: makeTransport } = createConnection(window.location.search);
// "Add project" uses the native folder picker in the app; the browser gets a path dialog.
const store = new AppStore(client, canPickFolder() ? { pickFolder: () => pickFolder({ title: "Add project" }) } : {});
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
