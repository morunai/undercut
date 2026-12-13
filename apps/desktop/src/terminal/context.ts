import { createContext, useContext } from "react";
import type { TerminalTransport } from "./transport";

export const TransportContext = createContext<TerminalTransport | null>(null);

export function useTransport(): TerminalTransport {
  const t = useContext(TransportContext);
  if (!t) throw new Error("TransportContext missing");
  return t;
}
