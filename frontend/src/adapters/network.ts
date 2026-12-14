import type { SanitizedDeployment } from "@/config/types.ts";

export function browserRpcUrl(config: SanitizedDeployment): string {
  const url = config.network.rpc_url;
  if (import.meta.env.DEV && /localhost:8000/.test(url)) {
    return "/soroban/rpc";
  }
  return url;
}

export function browserHorizonUrl(config: SanitizedDeployment): string {
  const url = config.network.horizon_url;
  if (import.meta.env.DEV && /localhost:8000/.test(url)) {
    return "/horizon";
  }
  return url;
}

export function riskParam(config: SanitizedDeployment, key: string): bigint {
  const raw = config.risk_parameters[key];
  if (raw === undefined || raw === "") {
    throw new Error(`risk_parameters.${key} is missing`);
  }
  return BigInt(raw);
}

export function starUsdParts(config: SanitizedDeployment): { code: string; issuer: string } {
  const [code, issuer] = config.assets.star_usd.classic_asset.split(":");
  if (!code || !issuer) {
    throw new Error("starUSD classic asset identity is malformed");
  }
  return { code, issuer };
}
