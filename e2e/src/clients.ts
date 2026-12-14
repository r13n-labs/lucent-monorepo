import { Keypair } from "@stellar/stellar-sdk";
import type { Deployment } from "./deployment.js";
import type { NetworkConfig } from "./network.js";
import { cliInvokeJson, identityForRole } from "./harness/cli-invoke.js";
import {
  readHorizonLedgerTimestamp,
  waitForLedgerTimestampAdvance,
} from "./harness/time.js";

export type OrderingHint = {
  previous_id: number | null;
  next_id: number | null;
};

export type Adjustment = {
  collateral_deposit: bigint;
  collateral_withdrawal: bigint;
  debt_increase: bigint;
  debt_repayment: bigint;
};

export type LiquidationTotals = {
  debt_offset: bigint;
  debt_redistributed: bigint;
  collateral_to_sp: bigint;
  collateral_redistributed: bigint;
  collateral_surplus: bigint;
  collateral_compensation: bigint;
  troves_liquidated: number;
};

export type RegistryRedemptionResult = {
  requested_debt: bigint;
  allocated_debt: bigint;
  redeemed_debt: bigint;
  collateral_sent: bigint;
  collateral_fee: bigint;
  branches_used: number;
};

function roleForKeypair(
  deployment: Deployment,
  kp: Keypair,
  extras?: { borrowerC?: string },
): "admin" | "borrower_a" | "borrower_b" | "borrower_c" {
  const pk = kp.publicKey();
  if (pk === deployment.accounts.admin) return "admin";
  if (pk === deployment.accounts.borrower_a) return "borrower_a";
  if (pk === deployment.accounts.borrower_b) return "borrower_b";
  if (
    pk === deployment.accounts.borrower_c ||
    (extras?.borrowerC !== undefined && pk === extras.borrowerC)
  ) {
    return "borrower_c";
  }
  throw new Error(`no CLI identity mapping for ${pk}`);
}

export class LucentClients {
  /** Public key for borrower_c when not recorded in an older deployment.json. */
  private borrowerCPublicKey: string | null = null;

  constructor(
    readonly network: NetworkConfig,
    readonly deployment: Deployment,
  ) {}

  async latestLedger(): Promise<number> {
    const res = await fetch(this.network.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestLedger",
        params: [],
      }),
    });
    if (!res.ok) {
      throw new Error(`getLatestLedger HTTP ${res.status}`);
    }
    const body = (await res.json()) as { result?: { sequence?: number } };
    const sequence = body.result?.sequence;
    if (!sequence) {
      throw new Error("getLatestLedger missing sequence");
    }
    return sequence;
  }

  /** Register an extra actor (borrower C) for CLI identity resolution. */
  registerBorrowerC(publicKey: string): void {
    this.borrowerCPublicKey = publicKey;
  }

  private roleOf(signer: Keypair): "admin" | "borrower_a" | "borrower_b" | "borrower_c" {
    return roleForKeypair(this.deployment, signer, {
      borrowerC: this.borrowerCPublicKey ?? undefined,
    });
  }

  /**
   * Best previous_id tip for opening at `rate` above every active trove:
   * the active trove with the greatest annual rate (or bootstrap if alone).
   */
  async highestRateActiveTrove(
    viewer: Keypair,
    fallbackId = 1,
  ): Promise<number> {
    // Prefer SortedTroves tail when available (highest rate / list tip).
    try {
      const tail = await this.sortedTrovesTail(viewer);
      if (tail !== null) {
        return tail;
      }
    } catch {
      // fall through to scan
    }
    let bestId = fallbackId;
    let bestRate = -1n;
    for (let id = 1; id <= 24; id += 1) {
      try {
        const status = await this.troveStatus(viewer, id);
        if (!/active|zombie/i.test(status)) {
          continue;
        }
        const latest = await this.latestTrove(viewer, id);
        const rate = BigInt(String(latest.trove.annual_interest_rate ?? 0));
        if (rate >= bestRate) {
          bestRate = rate;
          bestId = id;
        }
      } catch {
        // missing id
      }
    }
    return bestId;
  }

  private async mutate(
    signer: Keypair,
    contractId: string,
    method: string,
    args: string[],
  ): Promise<unknown> {
    // Aggregate interest is timestamp-dependent and conditionally calls the
    // controller/SAC/Stability Pool. If simulation runs in the same ledger as
    // the preceding settlement it can see zero interest, omit those contracts
    // from the footprint, and then trap when execution lands in the next
    // ledger with non-zero interest. Wait for close time to advance so both
    // phases take the same resource-access branch.
    await waitForLedgerTimestampAdvance({
      readTimestamp: () =>
        readHorizonLedgerTimestamp(this.network.horizonUrl),
    });
    return cliInvokeJson({
      network: this.network,
      sourceIdentity: identityForRole(this.roleOf(signer)),
      contractId,
      method,
      args,
      send: true,
    });
  }

  private view(
    viewer: Keypair,
    contractId: string,
    method: string,
    args: string[],
  ): unknown {
    return cliInvokeJson({
      network: this.network,
      sourceIdentity: identityForRole(this.roleOf(viewer)),
      contractId,
      method,
      args,
      send: false,
    });
  }

  async openTrove(
    owner: Keypair,
    params: {
      collateral: bigint;
      borrowed: bigint;
      annualRate: bigint;
      maximumUpfrontFee: bigint;
      orderingHint?: OrderingHint;
    },
  ): Promise<{ id: number; debt: bigint; collateral: bigint }> {
    const hint = params.orderingHint ?? { previous_id: null, next_id: null };
    const request = {
      owner: owner.publicKey(),
      collateral_amount: params.collateral.toString(),
      borrowed_amount: params.borrowed.toString(),
      annual_interest_rate: params.annualRate.toString(),
      maximum_upfront_fee: params.maximumUpfrontFee.toString(),
      batch_manager: null,
      ordering_hint: {
        previous_id: hint.previous_id ?? null,
        next_id: hint.next_id ?? null,
      },
    };
    const result = (await this.mutate(
      owner,
      this.deployment.contracts.borrower_operations,
      "open_trove",
      ["--request", JSON.stringify(request)],
    )) as Record<string, unknown> | null;
    if (!result || result.id === undefined || result.id === null) {
      throw new Error(
        `open_trove returned unexpected payload: ${JSON.stringify(result)}`,
      );
    }
    return {
      id: Number(result.id),
      debt: BigInt(String(result.debt ?? 0)),
      collateral: BigInt(String(result.collateral ?? 0)),
    };
  }

  async adjustTrove(
    caller: Keypair,
    params: {
      troveId: number;
      adjustment: Adjustment;
      newAnnualRate?: bigint | null;
      maximumUpfrontFee: bigint;
      orderingHint?: OrderingHint;
    },
  ): Promise<Record<string, unknown>> {
    if (params.troveId === undefined || params.troveId === null) {
      throw new Error("adjustTrove requires troveId");
    }
    const hint = params.orderingHint ?? { previous_id: null, next_id: null };
    const request = {
      caller: caller.publicKey(),
      trove_id: params.troveId,
      adjustment: {
        collateral_deposit: params.adjustment.collateral_deposit.toString(),
        collateral_withdrawal: params.adjustment.collateral_withdrawal.toString(),
        debt_increase: params.adjustment.debt_increase.toString(),
        debt_repayment: params.adjustment.debt_repayment.toString(),
      },
      new_annual_rate:
        params.newAnnualRate === undefined || params.newAnnualRate === null
          ? null
          : params.newAnnualRate.toString(),
      maximum_upfront_fee: params.maximumUpfrontFee.toString(),
      ordering_hint: {
        previous_id: hint.previous_id ?? null,
        next_id: hint.next_id ?? null,
      },
    };
    return (await this.mutate(
      caller,
      this.deployment.contracts.borrower_operations,
      "adjust_trove",
      ["--request", JSON.stringify(request)],
    )) as Record<string, unknown>;
  }

  async closeTrove(
    owner: Keypair,
    troveId: number,
    maximumDebt: bigint,
  ): Promise<unknown> {
    return this.mutate(
      owner,
      this.deployment.contracts.borrower_operations,
      "close_trove",
      [
        "--owner",
        owner.publicKey(),
        "--trove_id",
        String(troveId),
        "--maximum_debt",
        maximumDebt.toString(),
      ],
    );
  }

  async latestTrove(
    viewer: Keypair,
    troveId: number,
  ): Promise<{
    trove: Record<string, unknown>;
    entire_debt: bigint;
    entire_collateral: bigint;
    redistributed_debt_gain?: bigint;
  }> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.trove_manager,
      "latest_trove",
      ["--trove_id", String(troveId)],
    ) as Record<string, unknown>;
    const trove = raw.trove as Record<string, unknown>;
    return {
      trove,
      entire_debt: BigInt(String(raw.entire_debt ?? trove.debt)),
      entire_collateral: BigInt(
        String(raw.entire_collateral ?? trove.collateral),
      ),
      redistributed_debt_gain:
        raw.redistributed_debt_gain !== undefined
          ? BigInt(String(raw.redistributed_debt_gain))
          : undefined,
    };
  }

  async troveStatus(viewer: Keypair, troveId: number): Promise<string> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.trove_manager,
      "trove",
      ["--trove_id", String(troveId)],
    ) as Record<string, unknown>;
    const status = raw.status;
    if (typeof status === "string") {
      return status;
    }
    if (status && typeof status === "object" && "tag" in status) {
      return String((status as { tag: string }).tag);
    }
    if (Array.isArray(status)) {
      return String(status[0]);
    }
    return String(status ?? "");
  }

  async nftOwner(viewer: Keypair, troveId: number): Promise<string> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.trove_nft,
      "owner_of",
      ["--token_id", String(troveId)],
    );
    return String(raw);
  }

  async activeCount(viewer: Keypair): Promise<number> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.trove_manager,
      "active_count",
      [],
    );
    return Number(raw);
  }

  async pendingInterest(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.active_pool,
      "pending_interest",
      [],
    );
    return BigInt(String(raw));
  }

  async activePoolCollateral(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.active_pool,
      "accounted_collateral",
      [],
    );
    return BigInt(String(raw));
  }

  async activePoolDebt(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.active_pool,
      "debt",
      [],
    );
    return BigInt(String(raw));
  }

  async yieldOwed(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.stability_pool,
      "yield_owed",
      [],
    );
    return BigInt(String(raw));
  }

  async spCollateralBalance(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.stability_pool,
      "collateral_balance",
      [],
    );
    return BigInt(String(raw));
  }

  async shutdownPrice(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.branch_manager,
      "shutdown_price",
      [],
    );
    return BigInt(String(raw));
  }

  async latestBatch(
    viewer: Keypair,
    manager: string,
  ): Promise<{
    annual_interest_rate: bigint;
    annual_management_fee: bigint;
    total_debt_shares: bigint;
    debt_without_redistribution: bigint;
    collateral: bigint;
  }> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.trove_manager,
      "latest_batch",
      ["--manager", manager],
    ) as Record<string, unknown>;
    const batch = (raw.batch ?? raw) as Record<string, unknown>;
    return {
      annual_interest_rate: BigInt(String(batch.annual_interest_rate ?? 0)),
      annual_management_fee: BigInt(String(batch.annual_management_fee ?? 0)),
      total_debt_shares: BigInt(String(batch.total_debt_shares ?? 0)),
      debt_without_redistribution: BigInt(
        String(raw.debt_without_redistribution ?? batch.debt ?? 0),
      ),
      collateral: BigInt(String(batch.collateral ?? 0)),
    };
  }

  async batchCanBeKicked(viewer: Keypair, manager: string): Promise<boolean> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.trove_manager,
      "batch_can_be_kicked",
      ["--manager", manager],
    );
    return raw === true || raw === "true";
  }

  async kickFromBatch(
    caller: Keypair,
    troveId: number,
    orderingHint?: OrderingHint,
  ): Promise<Record<string, unknown>> {
    const hint = orderingHint ?? { previous_id: null, next_id: null };
    return (await this.mutate(
      caller,
      this.deployment.contracts.borrower_operations,
      "kick_from_batch",
      [
        "--caller",
        caller.publicKey(),
        "--trove_id",
        String(troveId),
        "--ordering_hint",
        JSON.stringify({
          previous_id: hint.previous_id,
          next_id: hint.next_id,
        }),
      ],
    )) as Record<string, unknown>;
  }

  async setBatchParameters(
    manager: Keypair,
    params: {
      annualRate: bigint;
      annualManagementFee: bigint;
      maximumUpfrontFee: bigint;
      orderingHints: OrderingHint[];
    },
  ): Promise<Record<string, unknown>> {
    return (await this.mutate(
      manager,
      this.deployment.contracts.borrower_operations,
      "set_batch_parameters",
      [
        "--request",
        JSON.stringify({
          manager: manager.publicKey(),
          annual_interest_rate: params.annualRate.toString(),
          annual_management_fee: params.annualManagementFee.toString(),
          maximum_upfront_fee: params.maximumUpfrontFee.toString(),
          ordering_hints: params.orderingHints.map((hint) => ({
            previous_id: hint.previous_id,
            next_id: hint.next_id,
          })),
        }),
      ],
    )) as Record<string, unknown>;
  }

  async approveNft(
    owner: Keypair,
    approved: string,
    tokenId: number,
    liveUntilLedger: number,
  ): Promise<void> {
    await this.mutate(
      owner,
      this.deployment.contracts.trove_nft,
      "approve",
      [
        "--approver",
        owner.publicKey(),
        "--approved",
        approved,
        "--token_id",
        String(tokenId),
        "--live_until_ledger",
        String(liveUntilLedger),
      ],
    );
  }

  async getApproved(viewer: Keypair, tokenId: number): Promise<string | null> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.trove_nft,
      "get_approved",
      ["--token_id", String(tokenId)],
    );
    if (raw === null || raw === undefined) {
      return null;
    }
    if (typeof raw === "object" && raw !== null && "None" in (raw as object)) {
      return null;
    }
    if (typeof raw === "object" && raw !== null && "Some" in (raw as object)) {
      return String((raw as { Some: unknown }).Some);
    }
    const value = String(raw);
    return value === "" || value === "null" ? null : value;
  }

  async transferFromNft(
    spender: Keypair,
    from: string,
    to: string,
    tokenId: number,
  ): Promise<void> {
    await this.mutate(
      spender,
      this.deployment.contracts.trove_nft,
      "transfer_from",
      [
        "--spender",
        spender.publicKey(),
        "--from",
        from,
        "--to",
        to,
        "--token_id",
        String(tokenId),
      ],
    );
  }

  async simulateOracleFailure(admin: Keypair): Promise<bigint> {
    const raw = await this.mutate(
      admin,
      this.deployment.contracts.xlm_usd_test_oracle,
      "simulate_failure",
      [
        "--admin",
        admin.publicKey(),
        "--branch_manager",
        this.deployment.contracts.branch_manager,
      ],
    );
    return BigInt(String(raw));
  }

  async shutdownFromPriceFeedFailure(
    caller: Keypair,
    priceFeed: string,
    lastGoodPrice: bigint,
  ): Promise<bigint> {
    const raw = await this.mutate(
      caller,
      this.deployment.contracts.branch_manager,
      "shutdown_from_price_feed_failure",
      [
        "--price_feed",
        priceFeed,
        "--last_good_price",
        lastGoodPrice.toString(),
      ],
    );
    return BigInt(String(raw));
  }

  async sortedTrovesTail(viewer: Keypair): Promise<number | null> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.sorted_troves,
      "tail",
      [],
    );
    if (raw === null || raw === undefined) {
      return null;
    }
    if (typeof raw === "object" && raw !== null && "None" in (raw as object)) {
      return null;
    }
    // Option may serialize as bare number or { Some: n }.
    if (typeof raw === "object" && raw !== null && "Some" in (raw as object)) {
      return Number((raw as { Some: unknown }).Some);
    }
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  async sortedTrovesHead(viewer: Keypair): Promise<number | null> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.sorted_troves,
      "head",
      [],
    );
    if (raw === null || raw === undefined) {
      return null;
    }
    if (typeof raw === "object" && raw !== null && "None" in (raw as object)) {
      return null;
    }
    if (typeof raw === "object" && raw !== null && "Some" in (raw as object)) {
      return Number((raw as { Some: unknown }).Some);
    }
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  async oraclePrice(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.xlm_usd_test_oracle,
      "price",
      [],
    ) as Record<string, unknown> | number | string;
    if (raw && typeof raw === "object" && "price" in raw) {
      return BigInt(String((raw as { price: unknown }).price));
    }
    return BigInt(String(raw));
  }

  async setOraclePrice(admin: Keypair, newPrice: bigint): Promise<void> {
    await this.mutate(
      admin,
      this.deployment.contracts.xlm_usd_test_oracle,
      "set_price",
      [
        "--admin",
        admin.publicKey(),
        "--new_price",
        newPrice.toString(),
      ],
    );
  }

  /**
   * Restore the reviewed mock price ($0.20) after a liquidation journey.
   * Always call from afterAll / finally so other files do not inherit a low price.
   */
  async restoreOraclePrice(
    admin: Keypair,
    original: bigint = 20_000_000_000_000n,
  ): Promise<void> {
    const current = await this.oraclePrice(admin);
    if (current !== original) {
      await this.setOraclePrice(admin, original);
    }
  }

  async batchLiquidateTroves(
    liquidator: Keypair,
    troveIds: number[],
  ): Promise<LiquidationTotals> {
    const raw = (await this.mutate(
      liquidator,
      this.deployment.contracts.branch_manager,
      "batch_liquidate_troves",
      [
        "--liquidator",
        liquidator.publicKey(),
        "--trove_ids",
        JSON.stringify(troveIds),
      ],
    )) as Record<string, unknown>;
    return {
      debt_offset: BigInt(String(raw.debt_offset ?? 0)),
      debt_redistributed: BigInt(String(raw.debt_redistributed ?? 0)),
      collateral_to_sp: BigInt(String(raw.collateral_to_sp ?? 0)),
      collateral_redistributed: BigInt(String(raw.collateral_redistributed ?? 0)),
      collateral_surplus: BigInt(String(raw.collateral_surplus ?? 0)),
      collateral_compensation: BigInt(String(raw.collateral_compensation ?? 0)),
      troves_liquidated: Number(raw.troves_liquidated ?? 0),
    };
  }

  async claimableSurplus(viewer: Keypair, account: string): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.coll_surplus_pool,
      "claimable",
      ["--account", account],
    );
    return BigInt(String(raw));
  }

  async claimSurplus(owner: Keypair): Promise<bigint> {
    const raw = await this.mutate(
      owner,
      this.deployment.contracts.borrower_operations,
      "claim_surplus",
      ["--owner", owner.publicKey()],
    );
    return BigInt(String(raw));
  }

  async defaultPoolDebt(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.default_pool,
      "debt",
      [],
    );
    return BigInt(String(raw));
  }

  async defaultPoolCollateral(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.default_pool,
      "accounted_collateral",
      [],
    );
    return BigInt(String(raw));
  }

  async baseRate(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.collateral_registry,
      "base_rate",
      [],
    );
    return BigInt(String(raw));
  }

  async decayedBaseRate(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.collateral_registry,
      "decayed_base_rate",
      [],
    );
    return BigInt(String(raw));
  }

  async previewBranchRedemptionRate(
    viewer: Keypair,
    token: string,
    amount: bigint,
  ): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.collateral_registry,
      "preview_branch_redemption_rate",
      ["--token", token, "--amount", amount.toString()],
    );
    return BigInt(String(raw));
  }

  /**
   * Normal multi-branch redemption through the collateral registry.
   * `maximumFee` is a rate-scale fraction (0..=RATE_SCALE); pass RATE_SCALE for no cap.
   */
  async redeemCollateral(
    redeemer: Keypair,
    amount: bigint,
    maximumFee: bigint,
    maxIterations: number,
  ): Promise<RegistryRedemptionResult> {
    const raw = (await this.mutate(
      redeemer,
      this.deployment.contracts.collateral_registry,
      "redeem_collateral",
      [
        "--redeemer",
        redeemer.publicKey(),
        "--amount",
        amount.toString(),
        "--maximum_fee",
        maximumFee.toString(),
        "--max_iterations",
        String(maxIterations),
      ],
    )) as Record<string, unknown>;
    return {
      requested_debt: BigInt(String(raw.requested_debt ?? 0)),
      allocated_debt: BigInt(String(raw.allocated_debt ?? 0)),
      redeemed_debt: BigInt(String(raw.redeemed_debt ?? 0)),
      collateral_sent: BigInt(String(raw.collateral_sent ?? 0)),
      collateral_fee: BigInt(String(raw.collateral_fee ?? 0)),
      branches_used: Number(raw.branches_used ?? 0),
    };
  }

  async provideToSp(
    depositor: Keypair,
    amount: bigint,
    claim: boolean,
  ): Promise<void> {
    await this.mutate(
      depositor,
      this.deployment.contracts.stability_pool,
      "provide",
      [
        "--depositor",
        depositor.publicKey(),
        "--amount",
        amount.toString(),
        "--claim",
        claim ? "true" : "false",
      ],
    );
  }

  async claimCollateral(depositor: Keypair): Promise<bigint> {
    const raw = await this.mutate(
      depositor,
      this.deployment.contracts.stability_pool,
      "claim_collateral",
      ["--depositor", depositor.publicKey()],
    );
    return BigInt(String(raw ?? 0));
  }

  async withdrawFromSp(
    depositor: Keypair,
    amount: bigint,
    claim: boolean,
  ): Promise<bigint> {
    const raw = await this.mutate(
      depositor,
      this.deployment.contracts.stability_pool,
      "withdraw",
      [
        "--depositor",
        depositor.publicKey(),
        "--requested_amount",
        amount.toString(),
        "--claim",
        claim ? "true" : "false",
      ],
    );
    return BigInt(String(raw));
  }

  async depositor(
    viewer: Keypair,
    account: string,
  ): Promise<{
    compounded_deposit: bigint;
    yield_gain: bigint;
    collateral_gain: bigint;
    stashed_collateral: bigint;
  }> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.stability_pool,
      "depositor",
      ["--account", account],
    ) as Record<string, unknown>;
    return {
      compounded_deposit: BigInt(String(raw.compounded_deposit)),
      yield_gain: BigInt(String(raw.yield_gain)),
      collateral_gain: BigInt(String(raw.collateral_gain)),
      stashed_collateral: BigInt(String(raw.stashed_collateral ?? 0)),
    };
  }

  async spTotalDeposits(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.stability_pool,
      "total_deposits",
      [],
    );
    return BigInt(String(raw));
  }

  // --- mint pause / NFT (slice 4a) ---

  async pauseMintingDebt(authority: Keypair): Promise<void> {
    await this.mutate(
      authority,
      this.deployment.contracts.branch_manager,
      "pause_minting_debt",
      ["--authority", authority.publicKey()],
    );
  }

  async unpauseMintingDebt(authority: Keypair): Promise<void> {
    await this.mutate(
      authority,
      this.deployment.contracts.branch_manager,
      "unpause_minting_debt",
      ["--authority", authority.publicKey()],
    );
  }

  async mintingDebtAllowed(viewer: Keypair): Promise<boolean> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.branch_manager,
      "minting_debt_allowed",
      [],
    );
    if (typeof raw === "boolean") {
      return raw;
    }
    if (raw === "true" || raw === "false") {
      return raw === "true";
    }
    return String(raw).toLowerCase() === "true";
  }

  /**
   * Transfer TroveNFT ownership. `from` must be the current owner and signs
   * the CLI invoke; nested `on_trove_transfer` auth is assembled by the CLI.
   */
  async transferTroveNft(
    from: Keypair,
    to: string,
    tokenId: number,
  ): Promise<void> {
    await this.mutate(
      from,
      this.deployment.contracts.trove_nft,
      "transfer",
      [
        "--from",
        from.publicKey(),
        "--to",
        to,
        "--token_id",
        String(tokenId),
      ],
    );
  }

  // --- interest delegate / shutdown (slice 4b) ---

  async setInterestDelegate(
    owner: Keypair,
    params: {
      troveId: number;
      delegate: string;
      minimumRate: bigint;
      maximumRate: bigint;
      minimumChangePeriod: number;
    },
  ): Promise<void> {
    await this.mutate(
      owner,
      this.deployment.contracts.borrower_operations,
      "set_interest_delegate",
      [
        "--owner",
        owner.publicKey(),
        "--trove_id",
        String(params.troveId),
        "--delegate",
        params.delegate,
        "--minimum_rate",
        params.minimumRate.toString(),
        "--maximum_rate",
        params.maximumRate.toString(),
        "--minimum_change_period",
        String(params.minimumChangePeriod),
      ],
    );
  }

  async removeInterestDelegate(owner: Keypair, troveId: number): Promise<void> {
    await this.mutate(
      owner,
      this.deployment.contracts.borrower_operations,
      "remove_interest_delegate",
      ["--owner", owner.publicKey(), "--trove_id", String(troveId)],
    );
  }

  async interestDelegate(
    viewer: Keypair,
    troveId: number,
  ): Promise<{
    account: string;
    minimum_rate: bigint;
    maximum_rate: bigint;
    minimum_change_period: number;
  } | null> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.borrower_operations,
      "interest_delegate",
      ["--trove_id", String(troveId)],
    );
    if (raw === null || raw === undefined) {
      return null;
    }
    if (typeof raw === "object" && raw !== null && "None" in (raw as object)) {
      return null;
    }
    const value =
      typeof raw === "object" && raw !== null && "Some" in (raw as object)
        ? (raw as { Some: Record<string, unknown> }).Some
        : (raw as Record<string, unknown>);
    if (!value || typeof value !== "object" || !("account" in value)) {
      return null;
    }
    return {
      account: String(value.account),
      minimum_rate: BigInt(String(value.minimum_rate ?? 0)),
      maximum_rate: BigInt(String(value.maximum_rate ?? 0)),
      minimum_change_period: Number(value.minimum_change_period ?? 0),
    };
  }

  /**
   * Permissionless irreversible branch shutdown. Succeeds only when
   * system TCR is below SCR (`shutdown_collateral_ratio`, 100% in profile).
   * Returns the shutdown ledger timestamp.
   */
  async shutdown(caller: Keypair): Promise<bigint> {
    const raw = await this.mutate(
      caller,
      this.deployment.contracts.branch_manager,
      "shutdown",
      [],
    );
    return BigInt(String(raw));
  }

  async shutdownTime(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.branch_manager,
      "shutdown_time",
      [],
    );
    return BigInt(String(raw));
  }

  async totalCollateralRatio(viewer: Keypair): Promise<bigint> {
    const raw = this.view(
      viewer,
      this.deployment.contracts.branch_manager,
      "total_collateral_ratio",
      [],
    );
    return BigInt(String(raw));
  }

  /**
   * Smoke helper for batch-manager registration. Re-registration fails with
   * BatchManagerAlreadyRegistered.
   */
  async switchBatch(
    owner: Keypair,
    params: {
      troveId: number;
      newBatchManager: string | null;
      individualInterestRate: bigint;
      maximumUpfrontFee: bigint;
      orderingHint?: OrderingHint;
    },
  ): Promise<Record<string, unknown>> {
    const hint = params.orderingHint ?? { previous_id: null, next_id: null };
    return (await this.mutate(
      owner,
      this.deployment.contracts.borrower_operations,
      "switch_batch",
      [
        "--request",
        JSON.stringify({
          owner: owner.publicKey(),
          trove_id: params.troveId,
          new_batch_manager: params.newBatchManager,
          individual_interest_rate: params.individualInterestRate.toString(),
          maximum_upfront_fee: params.maximumUpfrontFee.toString(),
          ordering_hint: {
            previous_id: hint.previous_id,
            next_id: hint.next_id,
          },
        }),
      ],
    )) as Record<string, unknown>;
  }

  async registerBatchManager(
    manager: Keypair,
    params: {
      minimumRate: bigint;
      maximumRate: bigint;
      minimumChangePeriod: number;
      annualRate: bigint;
      annualManagementFee: bigint;
    },
  ): Promise<void> {
    await this.mutate(
      manager,
      this.deployment.contracts.borrower_operations,
      "register_batch_manager",
      [
        "--manager",
        manager.publicKey(),
        "--minimum_rate",
        params.minimumRate.toString(),
        "--maximum_rate",
        params.maximumRate.toString(),
        "--minimum_change_period",
        String(params.minimumChangePeriod),
        "--annual_rate",
        params.annualRate.toString(),
        "--annual_management_fee",
        params.annualManagementFee.toString(),
      ],
    );
  }
}
