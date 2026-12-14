import { useEffect, useState, type ReactNode } from "react";

import { NowContext } from "@/hooks/useNow.ts";

/** One shared clock so relative times re-render together every 10 s. */
export function NowProvider({ children }: { children: ReactNode }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(id);
  }, []);
  return <NowContext.Provider value={now}>{children}</NowContext.Provider>;
}
