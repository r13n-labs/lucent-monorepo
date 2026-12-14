import { useCallback, useState } from "react";

import { fundWithFriendbot } from "@/adapters/horizon.ts";
import { toastFundFailed, toastFunded, toastFunding } from "@/lib/tx-toast.ts";
import { useProtocol } from "@/state/protocol.tsx";

export function useFriendbot(): { pending: boolean; fund: () => Promise<void> } {
  const { config, address, refresh } = useProtocol();
  const [pending, setPending] = useState(false);

  const fund = useCallback(async () => {
    if (!config || !address) {
      return;
    }
    const toastId = toastFunding();
    setPending(true);
    try {
      await fundWithFriendbot(config, address);
      await refresh();
      toastFunded(toastId);
    } catch (error) {
      toastFundFailed(error instanceof Error ? error.message : String(error), toastId);
    } finally {
      setPending(false);
    }
  }, [address, config, refresh]);

  return { pending, fund };
}
