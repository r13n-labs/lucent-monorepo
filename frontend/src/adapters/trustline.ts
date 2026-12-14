import {
  Asset,
  BASE_FEE,
  Horizon,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

import type { SanitizedDeployment } from "@/config/types.ts";

import { browserHorizonUrl, starUsdParts } from "./network.ts";
import { signTransactionXdr } from "./wallet.ts";

export type TrustlineStatus = {
  enabled: boolean;
  code: string;
  issuer: string;
};

export async function loadHorizonAccount(
  config: SanitizedDeployment,
  address: string,
): Promise<Horizon.AccountResponse> {
  const server = new Horizon.Server(browserHorizonUrl(config), { allowHttp: true });
  return server.loadAccount(address);
}

export async function detectStarUsdTrustline(
  config: SanitizedDeployment,
  address: string,
): Promise<TrustlineStatus> {
  const { code, issuer } = starUsdParts(config);
  const account = await loadHorizonAccount(config, address);
  const enabled = account.balances.some((balance) => {
    if (balance.asset_type === "native" || balance.asset_type === "liquidity_pool_shares") {
      return false;
    }
    return balance.asset_code === code && balance.asset_issuer === issuer;
  });
  return { enabled, code, issuer };
}

export async function buildEnableStarUsdXdr(
  config: SanitizedDeployment,
  address: string,
): Promise<string> {
  const { code, issuer } = starUsdParts(config);
  const account = await loadHorizonAccount(config, address);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: config.network.passphrase,
  })
    .addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) }))
    .setTimeout(60)
    .build();
  return tx.toXDR();
}

export async function submitHorizonTransaction(
  config: SanitizedDeployment,
  xdr: string,
): Promise<{ hash: string }> {
  const server = new Horizon.Server(browserHorizonUrl(config), { allowHttp: true });
  const result = await server.submitTransaction(
    TransactionBuilder.fromXDR(xdr, config.network.passphrase),
  );
  return { hash: result.hash };
}

export async function enableStarUsd(
  config: SanitizedDeployment,
  address: string,
): Promise<{ hash: string }> {
  const unsigned = await buildEnableStarUsdXdr(config, address);
  const signed = await signTransactionXdr(unsigned, {
    networkPassphrase: config.network.passphrase,
    address,
  });
  return submitHorizonTransaction(config, signed.signedTxXdr);
}
