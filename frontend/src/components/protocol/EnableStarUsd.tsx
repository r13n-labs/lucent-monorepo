import { useState } from "react";

import { enableStarUsd } from "@/adapters/trustline.ts";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DUPLICATE_SUBMIT_ERROR, initialTxState, reduceTx } from "@/domain/tx-machine.ts";
import {
  toastConfirmed,
  toastConfirming,
  toastDuplicateSubmit,
  toastFailed,
  toastSubmitted,
} from "@/lib/tx-toast.ts";
import { useProtocol } from "@/state/protocol.tsx";

export function EnableStarUsd() {
  const { config, address, wallet, refresh } = useProtocol();
  const [state, setState] = useState(initialTxState);
  if (!config || !address || !wallet || !wallet.accountExists || wallet.trustlineEnabled) {
    return null;
  }
  return (
    <Alert>
      <AlertTitle>Enable starUSD</AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        <p>
          This wallet has no local starUSD trustline. Create one before opening a vault so
          borrowed starUSD can be received.
        </p>
        <Button
          type="button"
          disabled={state.phase === "confirm_in_wallet"}
          onClick={() => {
            void (async () => {
              if (state.hash) {
                setState((current) => ({ ...current, error: DUPLICATE_SUBMIT_ERROR }));
                toastDuplicateSubmit();
                return;
              }
              const toastId = toastConfirming();
              setState((current) => reduceTx(current, { type: "confirm" }));
              try {
                const { hash } = await enableStarUsd(config, address);
                setState((current) => reduceTx(current, { type: "submit_ok", hash }));
                toastSubmitted(hash, toastId);
                setState((current) => reduceTx(current, { type: "confirmed" }));
                toastConfirmed(hash);
                await refresh();
                setState((current) => reduceTx(current, { type: "refresh_done" }));
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                setState((current) =>
                  reduceTx(current, {
                    type: "failed",
                    error: message,
                  }),
                );
                toastFailed(message, toastId);
              }
            })();
          }}
        >
          Enable starUSD
        </Button>
      </AlertDescription>
    </Alert>
  );
}
