import { createContext, useContext } from "react";
import { type AppState, type AppStore, useAppState } from "./store";

export const StoreContext = createContext<AppStore | null>(null);

export function useStore(): AppStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error("StoreContext missing");
  return store;
}

export function useApp(): [AppState, AppStore] {
  const store = useStore();
  return [useAppState(store), store];
}
