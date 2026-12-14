import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";

import { rememberVault } from "@/adapters/known-vaults.ts";
import { BranchCard } from "@/components/protocol/BranchCard.tsx";
import { EnableStarUsd } from "@/components/protocol/EnableStarUsd.tsx";
import { FundAccount } from "@/components/protocol/FundAccount.tsx";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { formatStarUsd } from "@/domain/format.ts";
import { useProtocol } from "@/state/protocol.tsx";

export function XlmBranchPage() {
  const { config, address, connect, branch, branchLoading, wallet } = useProtocol();
  const [troveId, setTroveId] = useState("");
  const navigate = useNavigate();

  function onLookup(event: FormEvent) {
    event.preventDefault();
    const id = Number(troveId);
    if (!Number.isInteger(id) || id < 1 || !config || !address) {
      return;
    }
    rememberVault(config.network.name, address, id);
    navigate(`/vaults/xlm/${id}`);
  }

  return (
    <>
      <header className="lucent-page-heading">
        <h1>XLM branch</h1>
        <p>Review branch conditions, open an XLM-backed position, or find a vault you own.</p>
      </header>
      {branchLoading ? <Skeleton className="h-64 w-full" /> : null}
      {branch ? (
        <BranchCard
          snapshot={branch}
          wallet={wallet}
          connected={Boolean(address)}
          onConnect={() => void connect()}
        />
      ) : null}
      <FundAccount />
      <EnableStarUsd />
      <Card>
        <CardHeader>
          <CardTitle>Known vaults</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="text-muted-foreground text-sm">
            This list is locally remembered and is never exhaustive. Look up a
            Trove ID you already own or were transferred.
          </p>
          {wallet && wallet.knownVaults.length === 0 ? (
            <p>No known vaults for this wallet yet.</p>
          ) : null}
          {wallet ? (
            <ul className="flex flex-col gap-2">
              {wallet.knownVaults.map((vault) => (
                <li key={vault.id}>
                  <Link to={`/vaults/xlm/${vault.id}`}>
                    Vault #{vault.id} — {vault.status} — {formatStarUsd(vault.entireDebt)} starUSD
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p>Connect a wallet to see remembered vaults.</p>
          )}
          <form className="flex flex-wrap items-end gap-3" onSubmit={onLookup}>
            <Field>
              <FieldLabel htmlFor="trove-id">Look up vault by Trove ID</FieldLabel>
              <Input
                id="trove-id"
                inputMode="numeric"
                value={troveId}
                onChange={(event) => setTroveId(event.target.value)}
              />
            </Field>
            <Button type="submit" disabled={!address}>
              Open known vault
            </Button>
          </form>
          <Button
            variant="outline"
            nativeButton={false}
            render={<Link to="/vaults/xlm/new" />}
          >
            Open XLM vault
          </Button>
        </CardContent>
      </Card>
    </>
  );
}
