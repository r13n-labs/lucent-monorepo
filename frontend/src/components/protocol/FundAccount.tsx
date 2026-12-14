import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { fundingGuidance } from "@/domain/funding.ts";
import { useFriendbot } from "@/hooks/useFriendbot.ts";
import { useProtocol } from "@/state/protocol.tsx";

export function FundAccount() {
  const { config, address, wallet } = useProtocol();
  const friendbot = useFriendbot();
  if (!config || !address || !wallet || wallet.accountExists) {
    return null;
  }
  const guidance = fundingGuidance(config, address);
  return (
    <Alert>
      <AlertTitle>Account not funded on this network</AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        {guidance.kind === "friendbot_button" ? (
          <>
            <p>
              Horizon has no account for this wallet yet. Fund it with Friendbot,
              then enable starUSD before opening a vault.
            </p>
            <Button
              type="button"
              disabled={friendbot.pending}
              onClick={() => void friendbot.fund()}
            >
              {friendbot.pending ? "Funding…" : "Fund with Friendbot"}
            </Button>
          </>
        ) : guidance.kind === "faucet_link" ? (
          <p>
            Horizon has no account for this wallet yet.{" "}
            <a className="underline" href={guidance.url} target="_blank" rel="noreferrer">
              Fund it with the testnet Friendbot
            </a>
            , then enable starUSD before opening a vault.
          </p>
        ) : (
          <p>
            Horizon has no account for this wallet yet. Send XLM to it from another
            wallet or an exchange, then enable starUSD before opening a vault.
          </p>
        )}
      </AlertDescription>
    </Alert>
  );
}
