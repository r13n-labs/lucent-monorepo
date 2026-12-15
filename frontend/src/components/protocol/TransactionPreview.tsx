import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { hasTxHash, type TxState } from "@/domain/tx-machine.ts";

export function TransactionPreview({
  title,
  children,
  state,
  onSimulate,
  onConfirm,
  onReset,
  disableSubmit,
  destructive = false,
  confirmLabel,
  embedded = false,
}: {
  title?: string;
  children: ReactNode;
  state: TxState;
  onSimulate: () => void;
  onConfirm: () => void;
  onReset: () => void;
  disableSubmit?: boolean;
  destructive?: boolean;
  confirmLabel?: string;
  /** Skip the nested card chrome when already inside a LayerCard primary surface. */
  embedded?: boolean;
}) {
  const pending = state.phase === "simulating" || state.phase === "confirm_in_wallet";
  const confirmDisabled =
    pending || Boolean(disableSubmit) || hasTxHash(state) || state.phase !== "review";

  const actionButtons = (
    <>
      <Button type="button" variant="outline" onClick={onSimulate} disabled={pending || disableSubmit}>
        Simulate
      </Button>
      {destructive ? (
        <Dialog>
          <DialogTrigger
            render={<Button type="button" variant="destructive" disabled={confirmDisabled} />}
          >
            {confirmLabel ?? "Confirm in wallet"}
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Close this vault?</DialogTitle>
              <DialogDescription>
                Closing repays the entire debt, returns the remaining collateral, and burns
                the vault NFT. Review the simulated amounts before continuing.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" />}>
                Cancel
              </DialogClose>
              <DialogClose
                render={<Button type="button" variant="destructive" onClick={onConfirm} />}
              >
                Close vault in wallet
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : (
        <Button type="button" onClick={onConfirm} disabled={confirmDisabled}>
          {confirmLabel ?? "Confirm in wallet"}
        </Button>
      )}
      <Button type="button" variant="ghost" onClick={onReset} disabled={pending}>
        Reset
      </Button>
    </>
  );

  const body = (
    <>
      {children}
      <div className="flex flex-wrap items-center gap-2 pt-1">{actionButtons}</div>
    </>
  );

  if (embedded) {
    return <div className="flex flex-col gap-3">{body}</div>;
  }

  return (
    <Card className="lucent-transaction" size="sm">
      {title ? (
        <CardHeader>
          <CardTitle>{title}</CardTitle>
        </CardHeader>
      ) : null}
      <CardContent className="flex flex-col gap-2.5">{body}</CardContent>
    </Card>
  );
}
