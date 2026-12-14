import { Keypair } from "@stellar/stellar-sdk";
import type { Deployment } from "../deployment.js";
import type { NetworkConfig } from "../network.js";
import type { Adjustment, OrderingHint } from "../clients.js";
import {
  addressArg,
  boolArg,
  i128Arg,
  invokeContract,
  optionArg,
  structArg,
  submitMutation,
  u32Arg,
  u64Arg,
  type InvokeArg,
} from "./invoke.js";
import type { MutationResult } from "./mutation-policy.js";

export type SdkCallOptions = {
  omitAuthAddresses?: string[];
  requireSignedAuth?: boolean;
  signers?: Keypair[];
};

function hintArg(hint?: OrderingHint): InvokeArg {
  return structArg({
    previous_id:
      hint?.previous_id === undefined || hint.previous_id === null
        ? optionArg(null)
        : optionArg(u32Arg(hint.previous_id)),
    next_id:
      hint?.next_id === undefined || hint.next_id === null
        ? optionArg(null)
        : optionArg(u32Arg(hint.next_id)),
  });
}

export class SdkMutations {
  constructor(
    readonly network: NetworkConfig,
    readonly deployment: Deployment,
  ) {}

  private opts(source: Keypair, extra?: SdkCallOptions) {
    return {
      network: this.network,
      source,
      signers: extra?.signers ?? [source],
      omitAuthAddresses: extra?.omitAuthAddresses,
      requireSignedAuth: extra?.requireSignedAuth,
    };
  }

  async inspectOpenTroveAuth(
    owner: Keypair,
    params: {
      collateral: bigint;
      borrowed: bigint;
      annualRate: bigint;
      maximumUpfrontFee: bigint;
      orderingHint?: OrderingHint;
    },
  ): Promise<MutationResult> {
    return submitMutation({
      ...this.opts(owner),
      contractId: this.deployment.contracts.borrower_operations,
      method: "open_trove",
      simulateOnly: true,
      args: [this.openRequestArg(owner, params)],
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
    extra?: SdkCallOptions,
  ): Promise<{ id: number; debt: bigint; collateral: bigint }> {
    const result = (await invokeContract({
      ...this.opts(owner, extra),
      contractId: this.deployment.contracts.borrower_operations,
      method: "open_trove",
      args: [this.openRequestArg(owner, params)],
    })) as Record<string, unknown>;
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
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(caller, extra),
      contractId: this.deployment.contracts.borrower_operations,
      method: "adjust_trove",
      args: [
        structArg({
          caller: addressArg(caller.publicKey()),
          trove_id: u32Arg(params.troveId),
          adjustment: structArg({
            collateral_deposit: i128Arg(params.adjustment.collateral_deposit),
            collateral_withdrawal: i128Arg(
              params.adjustment.collateral_withdrawal,
            ),
            debt_increase: i128Arg(params.adjustment.debt_increase),
            debt_repayment: i128Arg(params.adjustment.debt_repayment),
          }),
          new_annual_rate:
            params.newAnnualRate === undefined || params.newAnnualRate === null
              ? optionArg(null)
              : optionArg(i128Arg(params.newAnnualRate)),
          maximum_upfront_fee: i128Arg(params.maximumUpfrontFee),
          ordering_hint: hintArg(params.orderingHint),
        }),
      ],
    });
  }

  async closeTrove(
    owner: Keypair,
    troveId: number,
    maximumDebt: bigint,
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(owner, extra),
      contractId: this.deployment.contracts.borrower_operations,
      method: "close_trove",
      args: [
        addressArg(owner.publicKey()),
        u32Arg(troveId),
        i128Arg(maximumDebt),
      ],
    });
  }

  async provideToSp(
    depositor: Keypair,
    amount: bigint,
    claim: boolean,
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(depositor, extra),
      contractId: this.deployment.contracts.stability_pool,
      method: "provide",
      args: [
        addressArg(depositor.publicKey()),
        i128Arg(amount),
        boolArg(claim),
      ],
    });
  }

  async withdrawFromSp(
    depositor: Keypair,
    amount: bigint,
    claim: boolean,
    extra?: SdkCallOptions,
  ): Promise<bigint> {
    const raw = await invokeContract({
      ...this.opts(depositor, extra),
      contractId: this.deployment.contracts.stability_pool,
      method: "withdraw",
      args: [
        addressArg(depositor.publicKey()),
        i128Arg(amount),
        boolArg(claim),
      ],
    });
    return BigInt(String(raw ?? 0));
  }

  async claimCollateral(
    depositor: Keypair,
    extra?: SdkCallOptions,
  ): Promise<bigint> {
    const raw = await invokeContract({
      ...this.opts(depositor, extra),
      contractId: this.deployment.contracts.stability_pool,
      method: "claim_collateral",
      args: [addressArg(depositor.publicKey())],
    });
    return BigInt(String(raw ?? 0));
  }

  async setInterestDelegate(
    owner: Keypair,
    params: {
      troveId: number;
      delegate: string;
      minimumRate: bigint;
      maximumRate: bigint;
      minimumChangePeriod: number;
    },
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(owner, extra),
      contractId: this.deployment.contracts.borrower_operations,
      method: "set_interest_delegate",
      args: [
        addressArg(owner.publicKey()),
        u32Arg(params.troveId),
        addressArg(params.delegate),
        i128Arg(params.minimumRate),
        i128Arg(params.maximumRate),
        u64Arg(params.minimumChangePeriod),
      ],
    });
  }

  async switchBatch(
    owner: Keypair,
    params: {
      troveId: number;
      newBatchManager: string | null;
      individualInterestRate: bigint;
      maximumUpfrontFee: bigint;
      orderingHint?: OrderingHint;
    },
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(owner, extra),
      contractId: this.deployment.contracts.borrower_operations,
      method: "switch_batch",
      args: [
        structArg({
          owner: addressArg(owner.publicKey()),
          trove_id: u32Arg(params.troveId),
          new_batch_manager:
            params.newBatchManager === null
              ? optionArg(null)
              : optionArg(addressArg(params.newBatchManager)),
          individual_interest_rate: i128Arg(params.individualInterestRate),
          maximum_upfront_fee: i128Arg(params.maximumUpfrontFee),
          ordering_hint: hintArg(params.orderingHint),
        }),
      ],
    });
  }

  async transferTroveNft(
    from: Keypair,
    to: string,
    tokenId: number,
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(from, extra),
      contractId: this.deployment.contracts.trove_nft,
      method: "transfer",
      args: [addressArg(from.publicKey()), addressArg(to), u32Arg(tokenId)],
    });
  }

  async batchLiquidateTroves(
    liquidator: Keypair,
    troveIds: number[],
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(liquidator, extra),
      contractId: this.deployment.contracts.branch_manager,
      method: "batch_liquidate_troves",
      args: [
        addressArg(liquidator.publicKey()),
        { type: "vec", value: troveIds.map((id) => u32Arg(id)) },
      ],
    });
  }

  async claimSurplus(owner: Keypair, extra?: SdkCallOptions): Promise<bigint> {
    const raw = await invokeContract({
      ...this.opts(owner, extra),
      contractId: this.deployment.contracts.borrower_operations,
      method: "claim_surplus",
      args: [addressArg(owner.publicKey())],
    });
    return BigInt(String(raw ?? 0));
  }

  async redeemCollateral(
    redeemer: Keypair,
    amount: bigint,
    maximumFee: bigint,
    maxIterations: number,
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(redeemer, extra),
      contractId: this.deployment.contracts.collateral_registry,
      method: "redeem_collateral",
      args: [
        addressArg(redeemer.publicKey()),
        i128Arg(amount),
        i128Arg(maximumFee),
        u32Arg(maxIterations),
      ],
    });
  }

  async kickFromBatch(
    caller: Keypair,
    troveId: number,
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(caller, extra),
      contractId: this.deployment.contracts.borrower_operations,
      method: "kick_from_batch",
      args: [
        addressArg(caller.publicKey()),
        u32Arg(troveId),
        hintArg({ previous_id: null, next_id: null }),
      ],
    });
  }

  async approveNft(
    owner: Keypair,
    approved: string,
    tokenId: number,
    liveUntilLedger: number,
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(owner, extra),
      contractId: this.deployment.contracts.trove_nft,
      method: "approve",
      args: [
        addressArg(owner.publicKey()),
        addressArg(approved),
        u32Arg(tokenId),
        u32Arg(liveUntilLedger),
      ],
    });
  }

  async transferFromNft(
    spender: Keypair,
    from: string,
    to: string,
    tokenId: number,
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(spender, extra),
      contractId: this.deployment.contracts.trove_nft,
      method: "transfer_from",
      args: [
        addressArg(spender.publicKey()),
        addressArg(from),
        addressArg(to),
        u32Arg(tokenId),
      ],
    });
  }

  async shutdownFromPriceFeedFailure(
    caller: Keypair,
    priceFeed: string,
    lastGoodPrice: bigint,
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(caller, extra),
      contractId: this.deployment.contracts.branch_manager,
      method: "shutdown_from_price_feed_failure",
      args: [addressArg(priceFeed), i128Arg(lastGoodPrice)],
    });
  }

  async urgentRedemption(
    redeemer: Keypair,
    amount: bigint,
    troveIds: number[],
    minimumCollateral: bigint,
    extra?: SdkCallOptions,
  ): Promise<unknown> {
    return invokeContract({
      ...this.opts(redeemer, extra),
      contractId: this.deployment.contracts.branch_manager,
      method: "urgent_redemption",
      args: [
        addressArg(redeemer.publicKey()),
        i128Arg(amount),
        { type: "vec", value: troveIds.map((id) => u32Arg(id)) },
        i128Arg(minimumCollateral),
      ],
    });
  }

  private openRequestArg(
    owner: Keypair,
    params: {
      collateral: bigint;
      borrowed: bigint;
      annualRate: bigint;
      maximumUpfrontFee: bigint;
      orderingHint?: OrderingHint;
    },
  ): InvokeArg {
    return structArg({
      owner: addressArg(owner.publicKey()),
      collateral_amount: i128Arg(params.collateral),
      borrowed_amount: i128Arg(params.borrowed),
      annual_interest_rate: i128Arg(params.annualRate),
      maximum_upfront_fee: i128Arg(params.maximumUpfrontFee),
      batch_manager: optionArg(null),
      ordering_hint: hintArg(params.orderingHint),
    });
  }
}
