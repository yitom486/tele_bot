import { createContext } from "react";

/** A kept-alive reader still belongs to its own session when a different tab is selected. */
export const ReaderWorkspaceContext = createContext<{
  sessionId: string | null;
  root?: string;
}>({ sessionId: null });
