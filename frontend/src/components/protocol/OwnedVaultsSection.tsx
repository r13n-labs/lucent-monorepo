import { Link } from "react-router";

import type { BranchSnapshot, LatestTroveView, WalletSnapshot } from "@/adapters/query.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatPercent, formatStarUsd, formatToken } from "@/domain/format.ts";
import { collateralRatio } from "@/domain/math.ts";

import { InfoHint } from "./InfoHint.tsx";

export function OwnedVaultsSection({
  wallet,
  branch,
  loading,
}: {
  wallet?: WalletSnapshot;
  branch?: BranchSnapshot;
  loading?: boolean;
}) {
  if (!wallet) {
    return null;
  }

  const owned = wallet.knownVaults.filter((vault) => vault.owner === wallet.address);

  return (
    <section className="flex flex-col gap-3" aria-labelledby="your-vaults-heading">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="your-vaults-heading" className="text-base font-medium tracking-tight">
          Your vaults
        </h2>
        <InfoHint label="Your vaults">
          SubQuery discovers wallet vaults; contract reads supply current balances.
          Remembered IDs are included while recent transactions are being indexed.
        </InfoHint>
      </div>

      {loading ? <Skeleton className="h-24 w-full" /> : null}

      {!loading && owned.length === 0 ? (
        <div className="lucent-layer-card lucent-layer-card-surface flex flex-col gap-3">
          <p className="text-muted-foreground text-sm">
            No owned vaults found in the available data. Newly opened or transferred
            vaults may take time to appear. You can also look up a vault ID.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              nativeButton={false}
              render={<Link to="/vaults/xlm/new" />}
            >
              Open XLM vault
            </Button>
            <Button
              variant="outline"
              nativeButton={false}
              render={<Link to="/vaults/xlm" />}
            >
              Look up vault ID
            </Button>
          </div>
        </div>
      ) : null}

      {!loading && owned.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {owned.map((vault) => (
            <li key={vault.id}>
              <OwnedVaultRow vault={vault} price={branch?.price} />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function OwnedVaultRow({
  vault,
  price,
}: {
  vault: LatestTroveView;
  price?: bigint;
}) {
  const ratio =
    price && vault.entireDebt > 0n
      ? formatPercent(collateralRatio(vault.entireCollateral, vault.entireDebt, price))
      : null;

  return (
    <Link to={`/vaults/xlm/${vault.id}`} className="lucent-vault-row">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">Vault #{vault.id}</span>
        <Badge
          variant="outline"
          className={
            vault.status === "Active" ? "lucent-badge-status-active" : undefined
          }
        >
          {vault.status}
        </Badge>
      </div>
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-sm tabular-nums">
        <span>{formatToken(vault.entireCollateral)} XLM</span>
        <span>{formatStarUsd(vault.entireDebt)} starUSD</span>
        {ratio ? <span>{ratio}% CR</span> : null}
      </div>
    </Link>
  );
}
