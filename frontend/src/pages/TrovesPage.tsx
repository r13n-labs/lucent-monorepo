import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";

import { fetchIndexedVaultPage, type IndexedVault } from "@/adapters/indexer.ts";
import { AssetMark } from "@/components/protocol/AssetMark.tsx";
import { ProtocolOverview } from "@/components/protocol/ProtocolOverview.tsx";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { SanitizedDeployment } from "@/config/types.ts";
import { formatPercent, formatStarUsd, formatToken } from "@/domain/format.ts";
import { useProtocol } from "@/state/protocol.tsx";

/**
 * Every trove recorded by the indexer for the XLM branch, including troves
 * owned by other accounts and troves that have closed.
 *
 * "Trove" rather than "vault" is deliberate: this is the contract-level record
 * of the whole branch. A "vault" is the position a person selects and manages.
 */
export function TrovesPage() {
  const { config, protocolAvailable } = useProtocol();

  return (
    <>
      <header className="lucent-page-heading">
        <h1>Troves</h1>
        <p>
          Every trove the indexer has recorded on the XLM branch, including troves owned by
          other accounts and troves that have closed.
        </p>
      </header>

      <ProtocolOverview />

      {config?.indexer && protocolAvailable ? (
        // Keyed on the deployment so switching networks starts a fresh page
        // one, rather than re-querying with the previous network's cursor.
        <IndexedTroves key={config.fingerprint} config={config} />
      ) : (
        <p className="lucent-troves-empty" role="status">
          No indexer is configured for this network, so the branch record is unavailable. Open a
          trove you own directly from Vaults.
        </p>
      )}
    </>
  );
}

function IndexedTroves({ config }: { config: SanitizedDeployment }) {
  const [cursors, setCursors] = useState([0]);
  const after = cursors[cursors.length - 1];

  const query = useQuery({
    queryKey: ["troves", config.fingerprint, after],
    queryFn: ({ signal }) => fetchIndexedVaultPage(config, after, undefined, signal),
    refetchInterval: 30_000,
    retry: false,
  });

  const page = cursors.length;
  const rows = query.data?.nodes ?? [];

  return (
    <>
      {query.isPending ? (
        <div className="lucent-troves" aria-busy="true">
          <span className="sr-only" role="status">Loading troves</span>
          <Skeleton className="h-64 w-full rounded-3xl" />
        </div>
      ) : null}

      {query.isError ? (
        <p className="lucent-troves-empty" role="alert">
          The branch record could not be loaded: {query.error.message}. Values shown before this
          may now be out of date.
        </p>
      ) : null}

      {query.data ? (
        <section className="lucent-troves" aria-label="Indexed troves">
          <div className="lucent-troves-table">
            <div className="lucent-troves-head" aria-hidden="true">
              <span>Trove</span>
              <span>Collateral, XLM</span>
              <span>Recorded debt, starUSD</span>
              <span>Rate</span>
              <span>Observed ledger</span>
            </div>
            <ul className="lucent-troves-rows">
              {rows.map((trove) => (
                <li key={trove.troveId}>
                  <TroveRow trove={trove} />
                </li>
              ))}
            </ul>
          </div>

          {rows.length === 0 ? (
            <p className="lucent-troves-empty" role="status">
              {page === 1
                ? "The indexer has not recorded a trove on this branch yet."
                : "No troves on this page."}
            </p>
          ) : null}

          <footer className="lucent-troves-footer">
            <div className="lucent-troves-pager">
              <Button
                variant="outline"
                disabled={page === 1 || query.isFetching}
                onClick={() => setCursors((value) => value.slice(0, -1))}
              >
                Previous
              </Button>
              <Button
                variant="outline"
                disabled={!query.data.next || query.isFetching}
                onClick={() =>
                  setCursors((value) =>
                    query.data.next ? [...value, query.data.next] : value,
                  )
                }
              >
                Next
              </Button>
            </div>
          </footer>
        </section>
      ) : null}
    </>
  );
}

/** Closed troves hold no value, so they recede and let open troves lead. */
function TroveRow({ trove }: { trove: IndexedVault }) {
  const open = trove.status === "Active" || trove.status === "Zombie";
  return (
    <Link
      to={`/vaults/xlm/${trove.troveId}`}
      className={`lucent-trove-row${open ? "" : " is-closed"}`}
      aria-label={`Trove ${trove.troveId}, ${STATUS_COPY[trove.status] ?? trove.status}`}
    >
      <span className="lucent-trove-identity">
        <span className="lucent-trove-id">#{trove.troveId}</span>
        <TroveStatus status={trove.status} />
      </span>

      <span className="lucent-trove-value">
        <span className="lucent-trove-label">Collateral</span>
        <span className="lucent-trove-amount">
          <AssetMark asset="XLM" />
          {formatToken(BigInt(trove.collateral))}
        </span>
      </span>

      <span className="lucent-trove-value">
        <span className="lucent-trove-label">Recorded debt</span>
        <span className="lucent-trove-amount">
          <AssetMark asset="starUSD" />
          {trove.recordedDebt === null ? "Unavailable" : formatStarUsd(BigInt(trove.recordedDebt))}
        </span>
      </span>

      <span className="lucent-trove-value">
        <span className="lucent-trove-label">Rate</span>
        <span className="lucent-trove-amount">
          {trove.annualInterestRate === null
            ? "Unavailable"
            : `${formatPercent(BigInt(trove.annualInterestRate))}%`}
        </span>
      </span>

      <span className="lucent-trove-value">
        <span className="lucent-trove-label">Observed ledger</span>
        <span className="lucent-trove-amount lucent-ledger">{trove.observedLedger}</span>
      </span>
    </Link>
  );
}

const STATUS_COPY: Record<string, string> = {
  Active: "Active",
  Zombie: "Zombie",
  ClosedByOwner: "Closed by owner",
  ClosedByLiquidation: "Liquidated",
  NonExistent: "Not found",
};

/** State is carried by a dot and a word, never by hue alone. */
function TroveStatus({ status }: { status: string }) {
  const tone =
    status === "Active" ? "active" : status === "Zombie" ? "zombie" : status === "ClosedByLiquidation" ? "liquidated" : "closed";
  return (
    <span className={`lucent-trove-status is-${tone}`}>
      <span className="lucent-trove-status-dot" aria-hidden="true" />
      {STATUS_COPY[status] ?? status}
    </span>
  );
}
