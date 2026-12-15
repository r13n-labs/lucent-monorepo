import type { SanitizedDeployment } from "@/config/types.ts";

import { assembleMethod } from "./clients.ts";
import { fetchOpenVaultOrderingHint } from "./ordering-hint-rpc.ts";
import type { LatestTroveView } from "./query.ts";

export type AssembledMutation = {
  result: unknown;
  signAndSend: () => Promise<{ hash?: string; result?: unknown }>;
};

function contractHint(hint: { previous_id?: number; next_id?: number }) {
  return {
    previous_id: hint.previous_id ?? null,
    next_id: hint.next_id ?? null,
  };
}

export async function simulateOpenVault(
  config: SanitizedDeployment,
  owner: string,
  params: {
    collateral: bigint;
    borrowed: bigint;
    annualRate: bigint;
    maximumUpfrontFee: bigint;
  },
): Promise<AssembledMutation> {
  const orderingHint = await fetchOpenVaultOrderingHint(config, params.annualRate);
  return assembleMethod(config, config.contracts.borrower_operations, owner, "open_trove", {
    request: {
      owner,
      collateral_amount: params.collateral,
      borrowed_amount: params.borrowed,
      annual_interest_rate: params.annualRate,
      maximum_upfront_fee: params.maximumUpfrontFee,
      batch_manager: undefined,
      ordering_hint: contractHint(orderingHint),
    },
  });
}

export async function simulateAdjustVault(
  config: SanitizedDeployment,
  caller: string,
  params: {
    vault: Pick<LatestTroveView, "id" | "status" | "annualInterestRate" | "batchManager">;
    collateralDeposit: bigint;
    collateralWithdrawal: bigint;
    debtIncrease: bigint;
    debtRepayment: bigint;
    newAnnualRate?: bigint;
    maximumUpfrontFee: bigint;
  },
): Promise<AssembledMutation> {
  const { vault } = params;
  if (vault.batchManager && params.newAnnualRate !== undefined) {
    throw new Error("This vault’s batch manager controls its interest rate.");
  }
  // Reactivation inserts the vault back into SortedTroves even on a debt-only borrow.
  // Use its effective rate for ordering without requesting a rate change.
  const orderingRate =
    params.newAnnualRate ?? (vault.status === "Zombie" ? vault.annualInterestRate : undefined);
  const orderingHint =
    orderingRate === undefined
      ? {}
      : await fetchOpenVaultOrderingHint(config, orderingRate, {
          excludeId: vault.id,
          insertId: vault.id,
        });
  return assembleMethod(config, config.contracts.borrower_operations, caller, "adjust_trove", {
    request: {
      caller,
      trove_id: vault.id,
      adjustment: {
        collateral_deposit: params.collateralDeposit,
        collateral_withdrawal: params.collateralWithdrawal,
        debt_increase: params.debtIncrease,
        debt_repayment: params.debtRepayment,
      },
      new_annual_rate: params.newAnnualRate,
      maximum_upfront_fee: params.maximumUpfrontFee,
      ordering_hint: contractHint(orderingHint),
    },
  });
}

export async function simulateCloseVault(
  config: SanitizedDeployment,
  owner: string,
  troveId: number,
  maximumDebt: bigint,
): Promise<AssembledMutation> {
  return assembleMethod(config, config.contracts.borrower_operations, owner, "close_trove", {
    owner,
    trove_id: troveId,
    maximum_debt: maximumDebt,
  });
}

export async function simulateSpProvide(
  config: SanitizedDeployment,
  depositor: string,
  amount: bigint,
  claim: boolean,
): Promise<AssembledMutation> {
  return assembleMethod(config, config.contracts.stability_pool, depositor, "provide", {
    depositor,
    amount,
    claim,
  });
}

export async function simulateSpWithdraw(
  config: SanitizedDeployment,
  depositor: string,
  amount: bigint,
  claim: boolean,
): Promise<AssembledMutation> {
  return assembleMethod(config, config.contracts.stability_pool, depositor, "withdraw", {
    depositor,
    requested_amount: amount,
    claim,
  });
}

export async function simulateSpClaimCollateral(
  config: SanitizedDeployment,
  depositor: string,
): Promise<AssembledMutation> {
  return assembleMethod(
    config,
    config.contracts.stability_pool,
    depositor,
    "claim_collateral",
    { depositor },
  );
}

export async function simulateClaimSurplus(
  config: SanitizedDeployment,
  owner: string,
): Promise<AssembledMutation> {
  return assembleMethod(config, config.contracts.borrower_operations, owner, "claim_surplus", {
    owner,
  });
}

export async function simulateRedeem(
  config: SanitizedDeployment,
  redeemer: string,
  amount: bigint,
  maximumFee: bigint,
): Promise<AssembledMutation> {
  return assembleMethod(
    config,
    config.contracts.collateral_registry,
    redeemer,
    "redeem_collateral",
    {
      redeemer,
      amount,
      maximum_fee: maximumFee,
      max_iterations: 1,
    },
  );
}

export async function submitAssembled(
  assembled: AssembledMutation,
): Promise<{ hash: string; result: unknown }> {
  const sent = await assembled.signAndSend();
  if (!sent.hash) {
    throw new Error("Wallet submission returned no transaction hash");
  }
  return { hash: sent.hash, result: sent.result };
}
